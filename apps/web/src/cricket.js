import { applyDelivery } from '../../api/src/engine.js';
import { matchScorecard } from '../../api/src/scorecard.js';
import { computeNextDelivery } from '../../api/src/simulator.js';

export const short = (team) =>
  team
    .split(' ')
    .map((part) => part[0])
    .join('');
export const rate = (value) => (value == null ? '–' : value.toFixed(2));
export const resultText = (result) =>
  result.winner
    ? short(result.winner) +
      ' won by ' +
      result.margin +
      ' ' +
      (result.margin === 1 ? result.outcome.slice(0, -1) : result.outcome)
    : 'Match tied';
export const cardFor = (state) => matchScorecard(state);

// The simulator and browser project exactly the same innings changes from each committed event.
export function advance(state, event) {
  const { match, gameBalls, recentResults } = state;
  if (event.seq <= match.lastSeq) return state;
  if (
    event.seq !== match.lastSeq + 1 ||
    event.gameNumber !== match.currentGame ||
    event.innings !== match.currentInnings
  )
    throw new Error('Delivery gap');
  const { nextMatch, result } = applyDelivery(match, event);
  return {
    match: { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt },
    gameBalls: result ? [] : [...gameBalls, event],
    recentResults: result
      ? [{ ...result, finalSeq: event.seq }, ...recentResults.slice(0, 4)]
      : recentResults,
  };
}

// The next ball of the simulated preview, bowled at random unless an outcome is given.
export function sampleBall(match, outcome) {
  const { ball } = outcome ? applyDelivery(match, outcome) : computeNextDelivery(match);
  return { ...ball, seq: match.lastSeq + 1, recordedAt: new Date().toISOString() };
}

export function previewBall(state, outcome) {
  return advance(state, sampleBall(state.match, outcome));
}

export function preview() {
  let state = {
    match: {
      id: 'preview',
      teamBatting: 'Royal Challengers Bengaluru',
      teamBowling: 'Mumbai Indians',
      oversPerInnings: 20,
      maxWickets: 10,
      currentGame: 1,
      currentInnings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      lastSeq: 0,
      strikerIndex: 0,
      nonStrikerIndex: 1,
      bowlerIndex: 0,
      nextBatterIndex: 2,
      target: null,
    },
    gameBalls: [],
    recentResults: [],
  };
  const sequence =
    '011204011006120114201401001216'.repeat(4) +
    '141200611201042111600121140201'.repeat(2) +
    '1124000611121040021461';

  for (const [i, n] of [...sequence].entries()) {
    const wicket = [16, 38, 67, 94, 115, 140, 164, 179].includes(i);
    const runs = wicket ? 0 : Number(n);
    state = previewBall(state, { kind: 'legal', totalRuns: runs, batterRuns: runs, wicket });
  }
  return state;
}

export function token(ball) {
  if (ball.wicket) return 'W';
  if (ball.kind === 'legal') return String(ball.totalRuns);
  return (
    (ball.kind === 'wide' ? 'Wd' : 'Nb') + (ball.totalRuns > 1 ? '+' + (ball.totalRuns - 1) : '')
  );
}

export function groupedOvers(balls) {
  const overs = [];
  for (const ball of balls) {
    let over = overs.at(-1);
    if (!over || over.innings !== ball.innings || over.number !== ball.overNumber) {
      over = { innings: ball.innings, number: ball.overNumber, runs: 0, legal: 0, balls: [] };
      overs.push(over);
    }
    over.runs += ball.totalRuns;
    over.balls.push({ ...ball, label: ball.overNumber - 1 + '.' + (over.legal + 1) });
    if (ball.kind === 'legal') over.legal++;
  }
  return overs;
}
