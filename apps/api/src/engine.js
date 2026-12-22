export const TEAM_ROSTERS = {
  'Mumbai Indians': [
    { id: 'mm-1', name: 'R. Sharma' },
    { id: 'mm-2', name: 'I. Kishan' },
    { id: 'mm-3', name: 'S. Yadav' },
    { id: 'mm-4', name: 'T. Varma' },
    { id: 'mm-5', name: 'H. Pandya' },
    { id: 'mm-6', name: 'T. David' },
    { id: 'mm-7', name: 'M. Nabi' },
    { id: 'mm-8', name: 'G. Coetzee' },
    { id: 'mm-9', name: 'J. Bumrah' },
    { id: 'mm-10', name: 'P. Chawla' },
    { id: 'mm-11', name: 'A. Madhwal' },
  ],
  'Royal Challengers Bengaluru': [
    { id: 'bb-1', name: 'V. Kohli' },
    { id: 'bb-2', name: 'F. du Plessis' },
    { id: 'bb-3', name: 'R. Patidar' },
    { id: 'bb-4', name: 'G. Maxwell' },
    { id: 'bb-5', name: 'C. Green' },
    { id: 'bb-6', name: 'D. Karthik' },
    { id: 'bb-7', name: 'M. Lomror' },
    { id: 'bb-8', name: 'K. Sharma' },
    { id: 'bb-9', name: 'M. Siraj' },
    { id: 'bb-10', name: 'Y. Dayal' },
    { id: 'bb-11', name: 'L. Ferguson' },
  ],
};

for (const team of Object.values(TEAM_ROSTERS)) {
  team.forEach(Object.freeze);
  Object.freeze(team);
}
Object.freeze(TEAM_ROSTERS);

export function getRoster(teamName, fallbackPrefix) {
  if (Object.hasOwn(TEAM_ROSTERS, teamName)) return TEAM_ROSTERS[teamName];
  return Array.from({ length: 11 }, (_, i) => ({
    id: `${fallbackPrefix}-${i + 1}`,
    name: `${teamName} Player ${i + 1}`,
  }));
}

export function activePlayers(match) {
  const batting = getRoster(match.teamBatting, 'bat');
  const bowling = getRoster(match.teamBowling, 'bowl');
  // Rotate through the last five players in the bowling roster.
  const slot = bowling.length - 1 - (match.bowlerIndex % Math.min(5, bowling.length));
  return {
    striker: batting[match.strikerIndex],
    nonStriker: batting[match.nonStrikerIndex],
    bowler: bowling[slot],
  };
}

function gameResult(match, runs, wickets) {
  const firstRuns = match.target - 1;
  const chased = runs > firstRuns;
  const tied = runs === firstRuns;
  return {
    gameNumber: match.currentGame,
    firstTeam: match.teamBowling,
    firstRuns,
    secondTeam: match.teamBatting,
    secondRuns: runs,
    winner: tied ? null : chased ? match.teamBatting : match.teamBowling,
    outcome: tied ? 'tie' : chased ? 'wickets' : 'runs',
    margin: chased ? match.maxWickets - wickets : firstRuns - runs,
  };
}

function beginInnings(match, runs) {
  const chasing = match.currentInnings === 1;
  return {
    oversPerInnings: match.oversPerInnings,
    maxWickets: match.maxWickets,
    teamBatting: match.teamBowling,
    teamBowling: match.teamBatting,
    currentGame: match.currentGame + (chasing ? 0 : 1),
    currentInnings: chasing ? 2 : 1,
    target: chasing ? runs + 1 : null,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    strikerIndex: 0,
    nonStrikerIndex: 1,
    nextBatterIndex: 2,
    bowlerIndex: 0,
    legacyDismissals: [],
  };
}

function validateOutcome(outcome) {
  if (
    !outcome ||
    !['legal', 'wide', 'no-ball'].includes(outcome.kind) ||
    !Number.isSafeInteger(outcome.totalRuns) ||
    outcome.totalRuns < 0 ||
    !Number.isSafeInteger(outcome.batterRuns) ||
    outcome.batterRuns < 0 ||
    outcome.batterRuns > outcome.totalRuns - (outcome.kind === 'legal' ? 0 : 1) ||
    (outcome.kind === 'wide' && outcome.batterRuns !== 0) ||
    (outcome.wicket &&
      (outcome.kind !== 'legal' ||
        outcome.totalRuns !== 0 ||
        !['caught', 'bowled'].includes(outcome.dismissalKind ?? 'bowled'))) ||
    typeof outcome.wicket !== 'boolean'
  ) {
    throw new TypeError('Invalid simulated delivery outcome');
  }
}

// Only cricket state flows into the next delivery. The store owns sequence and timestamps.
export function applyDelivery(match, outcome) {
  validateOutcome(outcome);
  let { strikerIndex, nonStrikerIndex, nextBatterIndex, bowlerIndex } = match;
  const { legacyDismissals = [] } = match;
  if (
    ![strikerIndex, nonStrikerIndex, nextBatterIndex].every(Number.isInteger) ||
    strikerIndex < 0 ||
    nonStrikerIndex < 0 ||
    strikerIndex === nonStrikerIndex ||
    Math.max(strikerIndex, nonStrikerIndex) >= nextBatterIndex ||
    nextBatterIndex > 11 ||
    match.maxWickets > 10 ||
    (match.currentInnings === 2 && !(match.target > 0))
  ) {
    throw new TypeError('Invalid innings state');
  }
  const { striker: batter, bowler } = activePlayers(match);

  const overNumber = Math.floor(match.legalBalls / 6) + 1;

  const ball = {
    gameNumber: match.currentGame,
    innings: match.currentInnings,
    overNumber,
    batterId: batter.id,
    batterName: batter.name,
    bowlerId: bowler.id,
    bowlerName: bowler.name,
    kind: outcome.kind,
    totalRuns: outcome.totalRuns,
    batterRuns: outcome.batterRuns,
    wicket: outcome.wicket,
    dismissalKind: outcome.wicket ? (outcome.dismissalKind ?? 'bowled') : null,
    dismissedBatterId: outcome.wicket ? batter.id : null,
  };

  const runs = match.runs + ball.totalRuns;
  const wickets = match.wickets + Number(ball.wicket);
  const legalBalls = match.legalBalls + Number(ball.kind === 'legal');
  if (
    wickets >= match.maxWickets ||
    legalBalls >= match.oversPerInnings * 6 ||
    (match.currentInnings === 2 && runs >= match.target)
  ) {
    return {
      ball,
      result: match.currentInnings === 2 ? gameResult(match, runs, wickets) : null,
      nextMatch: beginInnings(match, runs),
    };
  }

  if (ball.wicket) {
    if (nextBatterIndex >= getRoster(match.teamBatting, 'bat').length)
      throw new RangeError('No batter available');
    strikerIndex = nextBatterIndex;
    nextBatterIndex += 1;
    while (legacyDismissals.includes(nextBatterIndex)) nextBatterIndex++;
  }
  // The mandatory wide/no-ball penalty never changes ends.
  const completedRuns = ball.totalRuns - Number(ball.kind !== 'legal');
  const endOfOver = ball.kind === 'legal' && legalBalls % 6 === 0;
  if ((completedRuns % 2 === 1) !== endOfOver) {
    [strikerIndex, nonStrikerIndex] = [nonStrikerIndex, strikerIndex];
  }
  if (endOfOver) bowlerIndex++;
  return {
    ball,
    result: null,
    nextMatch: {
      oversPerInnings: match.oversPerInnings,
      maxWickets: match.maxWickets,
      teamBatting: match.teamBatting,
      teamBowling: match.teamBowling,
      currentGame: match.currentGame,
      currentInnings: match.currentInnings,
      target: match.target,
      runs,
      wickets,
      legalBalls,
      strikerIndex,
      nonStrikerIndex,
      nextBatterIndex,
      bowlerIndex,
      legacyDismissals: [...legacyDismissals],
    },
  };
}
