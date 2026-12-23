// Pure prediction rules. No Node imports: the browser will share this file.
export const BUCKETS = ['0-5', '6-10', '11+'];

export function bucketFor(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

// 10 for the exact bucket, 3 for a neighbouring one, 0 for two apart.
export function pointsFor(bucket, runs) {
  const distance = Math.abs(BUCKETS.indexOf(bucket) - BUCKETS.indexOf(bucketFor(runs)));
  return [10, 3, 0][distance];
}

// The one over fans may predict now, or null when predictions are closed.
export function openOver(match, currentOverStarted) {
  const current = Math.floor(match.legalBalls / 6) + 1;
  const over = currentOverStarted ? current + 1 : current;
  if (over <= match.oversPerInnings) return { innings: match.currentInnings, over };
  // The next game's overs open only once it starts.
  return match.currentInnings === 1 ? { innings: 2, over: 1 } : null;
}

// Why the requested over cannot be predicted, or null when it can.
export function rejectionFor(requested, open) {
  if (!open) return 'closed';
  const order = requested.innings - open.innings || requested.over - open.over;
  if (order < 0) return 'started';
  if (order > 0) return 'not-open';
  return null;
}
