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

const activeMatches = new Set();

export class SimulatorConflict extends Error {}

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
  if (activeMatches.has(matchId)) {
    throw new SimulatorConflict(`Simulator already started for match "${matchId}"`);
  }
  activeMatches.add(matchId);

  let stopping = null;
  let paused = false;
  let owner = null;
  let timer = null;
  let queue = Promise.resolve();
  let lastCommitAt = null;
  const gapStats = { count: 0, lastGapMs: null, maxGapMs: 0, totalGapMs: 0 };

  async function deliver() {
    const startedAt = now();
    const committed = await owner.commitNextBall(matchId, (currentMatch) =>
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
    // Not awaited, so a slow board read never holds up the next ball. It never rejects.
    if (committed.leaderboardChanged) hub?.publishLeaderboard?.(matchId);

    const tickInfo = {
      seq: committed.ball.seq,
      gameNumber: committed.ball.gameNumber,
      innings: committed.ball.innings,
      commitMs: finishedAt - startedAt,
      actualGapMs,
      ball: committed.ball,
      match: committed.match,
      result: committed.result ?? null,
    };
    onTick?.(tickInfo);
    return tickInfo;
  }

  // Serialize controls with ticks, including the initial lock attempt. A failed
  // operation rejects its caller without breaking subsequent commands.
  function enqueue(operation) {
    if (stopping) return Promise.reject(new SimulatorConflict('Simulator is stopping'));
    const pending = queue.then(operation);
    queue = pending.catch(() => {});
    return pending;
  }

  function report(error) {
    logger.error?.(`Simulator error for match "${matchId}":`, error);
  }

  async function acquire() {
    if (!store.tryAcquireSimulator) return store; // In-memory stores.
    return store.tryAcquireSimulator(matchId, (error) => {
      owner = null;
      paused = false;
      report(error);
      scheduleNext();
    });
  }

  function scheduleNext() {
    clearTimeout(timer);
    if (stopping || paused) return;
    const scheduled = setTimeout(() => {
      enqueue(async () => {
        if (paused || stopping || scheduled !== timer) return;
        try {
          if (!owner) owner = await acquire();
          if (owner && !stopping) await deliver();
        } finally {
          scheduleNext();
        }
      }).catch(report);
    }, intervalMs);
    timer = scheduled;
    timer.unref?.();
  }

  enqueue(async () => {
    try {
      owner = await acquire();
      if (!owner) logger.warn?.(`Simulator standby for match "${matchId}"`);
    } finally {
      scheduleNext();
    }
  }).catch(report);

  function status() {
    return { matchId, intervalMs, state: !owner ? 'standby' : paused ? 'paused' : 'running' };
  }

  function control(action) {
    return enqueue(async () => {
      if (action === 'status') return status();
      if (!owner) owner = await acquire();
      if (!owner) throw new SimulatorConflict('Another instance owns this simulator');
      if (action === 'step') {
        clearTimeout(timer);
        try {
          const tick = await deliver();
          return { ...status(), tick };
        } finally {
          scheduleNext();
        }
      }
      if (action === 'pause') paused = true;
      else if (action === 'resume' || action === 'restart') {
        if (action === 'restart') lastCommitAt = null;
        else if (!paused) return status();
        paused = false;
      } else throw new TypeError('Unknown simulator action');
      scheduleNext();
      return status();
    });
  }

  return {
    matchId,
    control,
    step: async () => (await control('step')).tick,
    getGapStats: () => ({
      ...gapStats,
      avgGapMs: gapStats.count === 0 ? null : gapStats.totalGapMs / gapStats.count,
    }),
    stop() {
      clearTimeout(timer);
      stopping ??= queue
        .then(() => owner?.release?.())
        .finally(() => activeMatches.delete(matchId));
      return stopping;
    },
  };
}
