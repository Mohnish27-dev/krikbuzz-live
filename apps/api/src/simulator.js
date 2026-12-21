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

// Weighted outcomes distinguishing batterRuns (credited to the batter)
// from totalRuns (team runs including wides and no-ball extras).
const DELIVERY_OUTCOMES = [
  { weight: 24, kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: false },
  { weight: 28, kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false },
  { weight: 12, kind: 'legal', totalRuns: 2, batterRuns: 2, wicket: false },
  { weight: 2, kind: 'legal', totalRuns: 3, batterRuns: 3, wicket: false },
  { weight: 12, kind: 'legal', totalRuns: 4, batterRuns: 4, wicket: false },
  { weight: 6, kind: 'legal', totalRuns: 6, batterRuns: 6, wicket: false },
  { weight: 6, kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: true, dismissalKind: 'caught' },
  { weight: 2, kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: true, dismissalKind: 'bowled' },
  { weight: 4, kind: 'wide', totalRuns: 1, batterRuns: 0, wicket: false },
  { weight: 2, kind: 'no-ball', totalRuns: 1, batterRuns: 0, wicket: false },
  { weight: 2, kind: 'no-ball', totalRuns: 3, batterRuns: 2, wicket: false },
];

const TOTAL_WEIGHT = DELIVERY_OUTCOMES.reduce((sum, item) => sum + item.weight, 0);

export function pickWeightedOutcome(rng = Math.random) {
  let cursor = rng() * TOTAL_WEIGHT;
  for (const outcome of DELIVERY_OUTCOMES) {
    cursor -= outcome.weight;
    if (cursor < 0) return { ...outcome };
  }
  return { ...DELIVERY_OUTCOMES[0] };
}

function getRoster(teamName, fallbackPrefix) {
  if (TEAM_ROSTERS[teamName]) return TEAM_ROSTERS[teamName];
  return Array.from({ length: 11 }, (_, i) => ({
    id: `${fallbackPrefix}-${i + 1}`,
    name: `${teamName} Player ${i + 1}`,
  }));
}

// Pure transition: takes the current locked match snapshot and returns
// the ball to persist plus the next match snapshot (leaving lastSeq to the store).
export function computeNextDelivery(match, { pickOutcome = () => pickWeightedOutcome() } = {}) {
  const battingRoster = getRoster(match.teamBatting, 'bat');
  const bowlingRoster = getRoster(match.teamBowling, 'bowl');

  const batter = battingRoster[match.batterIndex % battingRoster.length];
  // Bowlers come from the tail of the bowling roster so openers aren't bowling.
  const bowlerSlot =
    bowlingRoster.length - 1 - (match.bowlerIndex % Math.min(5, bowlingRoster.length));
  const bowler = bowlingRoster[bowlerSlot];

  const outcome = pickOutcome(match);
  if (
    !['legal', 'wide', 'no-ball'].includes(outcome.kind) ||
    !Number.isSafeInteger(outcome.totalRuns) ||
    outcome.totalRuns < 0 ||
    !Number.isSafeInteger(outcome.batterRuns) ||
    outcome.batterRuns < 0 ||
    outcome.batterRuns > outcome.totalRuns ||
    (outcome.kind !== 'legal' && outcome.totalRuns === 0) ||
    typeof outcome.wicket !== 'boolean'
  ) {
    throw new TypeError('Invalid simulated delivery outcome');
  }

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

  let nextRuns = match.runs + ball.totalRuns;
  let nextWickets = match.wickets + (ball.wicket ? 1 : 0);
  let nextLegalBalls = match.legalBalls + (ball.kind === 'legal' ? 1 : 0);
  let nextBatterIndex = match.batterIndex;
  let nextBowlerIndex = match.bowlerIndex;

  if (ball.wicket) {
    nextBatterIndex += 1;
  } else if (ball.batterRuns % 2 === 1) {
    nextBatterIndex += 1;
  }

  if (ball.kind === 'legal' && nextLegalBalls % 6 === 0) {
    nextBowlerIndex += 1;
    nextBatterIndex += 1;
  }

  const maxLegalBalls = match.oversPerInnings * 6;
  let nextGame = match.currentGame;
  let nextInnings = match.currentInnings;
  let nextTeamBatting = match.teamBatting;
  let nextTeamBowling = match.teamBowling;
  let nextTarget = match.target;

  const inningsAllOut = nextWickets >= match.maxWickets;
  const inningsOversDone = nextLegalBalls >= maxLegalBalls;
  const targetChased =
    match.currentInnings === 2 && match.target !== null && nextRuns >= match.target;

  if (match.currentInnings === 1 && (inningsAllOut || inningsOversDone)) {
    nextInnings = 2;
    nextTarget = nextRuns + 1;
    nextRuns = 0;
    nextWickets = 0;
    nextLegalBalls = 0;
    nextTeamBatting = match.teamBowling;
    nextTeamBowling = match.teamBatting;
    nextBatterIndex = 0;
    nextBowlerIndex = 0;
  } else if (match.currentInnings === 2 && (targetChased || inningsAllOut || inningsOversDone)) {
    // Advance current_game while keeping seq strictly increasing in storage.
    nextGame = match.currentGame + 1;
    nextInnings = 1;
    nextTarget = null;
    nextRuns = 0;
    nextWickets = 0;
    nextLegalBalls = 0;
    nextTeamBatting = match.teamBowling;
    nextTeamBowling = match.teamBatting;
    nextBatterIndex = 0;
    nextBowlerIndex = 0;
  }

  return {
    ball,
    nextMatch: {
      teamBatting: nextTeamBatting,
      teamBowling: nextTeamBowling,
      currentGame: nextGame,
      currentInnings: nextInnings,
      runs: nextRuns,
      wickets: nextWickets,
      legalBalls: nextLegalBalls,
      target: nextTarget,
      batterIndex: nextBatterIndex,
      bowlerIndex: nextBowlerIndex,
    },
  };
}

export function startSimulator({
  store,
  hub,
  matchId = 'demo',
  intervalMs = 2500,
  pickOutcome = () => pickWeightedOutcome(),
  logger = console,
  onTick,
  now = () => Date.now(),
}) {
  let stopped = false;
  let timer = null;
  let inFlight = null;
  let lastCommitAt = null;
  const gapStats = { count: 0, lastGapMs: null, maxGapMs: 0, totalGapMs: 0 };

  async function step() {
    const startedAt = now();
    const committed = await store.commitNextBall(matchId, (currentMatch) =>
      computeNextDelivery(currentMatch, { pickOutcome }),
    );
    const finishedAt = now();

    const actualGapMs = lastCommitAt === null ? null : finishedAt - lastCommitAt;
    lastCommitAt = finishedAt;
    if (actualGapMs !== null) {
      gapStats.count += 1;
      gapStats.lastGapMs = actualGapMs;
      gapStats.maxGapMs = Math.max(gapStats.maxGapMs, actualGapMs);
      gapStats.totalGapMs += actualGapMs;
    }

    // Publish strictly AFTER the DB transaction has committed.
    hub?.publishBall(matchId, committed.ball);

    const tickInfo = {
      seq: committed.ball.seq,
      gameNumber: committed.ball.gameNumber,
      innings: committed.ball.innings,
      commitMs: finishedAt - startedAt,
      actualGapMs,
      ball: committed.ball,
      match: committed.match,
    };
    onTick?.(tickInfo);
    return tickInfo;
  }

  function scheduleNext() {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = step()
        .catch((error) => {
          logger.error?.(`Simulator error for match "${matchId}":`, error);
        })
        .finally(() => {
          inFlight = null;
          scheduleNext();
        });
    }, intervalMs);
    timer.unref?.();
  }

  scheduleNext();

  return {
    step,
    getGapStats: () => ({
      ...gapStats,
      avgGapMs: gapStats.count === 0 ? null : gapStats.totalGapMs / gapStats.count,
    }),
    async stop() {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight !== null) {
        await inFlight;
      }
    },
  };
}
