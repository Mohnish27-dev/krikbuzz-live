import { applyDelivery } from './engine.js';
export { TEAM_ROSTERS } from './engine.js';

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

// Random selection stays outside the deterministic cricket rules.
export function computeNextDelivery(match, { pickOutcome = () => pickWeightedOutcome() } = {}) {
  return applyDelivery(match, pickOutcome(match));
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
