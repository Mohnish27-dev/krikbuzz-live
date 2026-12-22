export function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function runsPerOver(runs, legalBalls) {
  return legalBalls === 0 ? null : (runs * 6) / legalBalls;
}

// Input is one innings, in delivery order. Runs already include extras.
export function scoreInnings(deliveries) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  for (const ball of deliveries) {
    if (
      !['legal', 'wide', 'no-ball'].includes(ball.kind) ||
      !Number.isSafeInteger(ball.totalRuns) ||
      ball.totalRuns < 0 ||
      (ball.kind !== 'legal' && ball.totalRuns === 0) ||
      typeof ball.wicket !== 'boolean'
    ) {
      throw new TypeError('Invalid delivery');
    }
    runs += ball.totalRuns;
    if (ball.wicket) wickets += 1;
    if (ball.kind === 'legal') legalBalls += 1;
  }

  const overs = formatOvers(legalBalls);
  const runRate = runsPerOver(runs, legalBalls);
  return { runs, wickets, legalBalls, overs, runRate };
}
