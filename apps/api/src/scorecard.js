import { activePlayers, getRoster } from './engine.js';
import { formatOvers, runsPerOver, scoreInnings } from './score.js';

function deliveryToken(ball) {
  if (ball.wicket) return 'W';
  if (ball.kind === 'legal') return String(ball.totalRuns);
  const label = ball.kind === 'wide' ? 'Wd' : 'Nb';
  return ball.totalRuns === 1 ? label : `${label}+${ball.totalRuns - 1}`;
}

function requiredRate(target, runs, remainingBalls) {
  if (target == null) return null;
  if (runs >= target) return 0;
  return runsPerOver(target - runs, remainingBalls);
}

function chaseStats(match, innings, score) {
  const remainingBalls = Math.max(0, match.oversPerInnings * 6 - score.legalBalls);
  const target = innings === 2 ? match.target : null;
  return {
    target,
    remainingBalls,
    requiredRunRate: requiredRate(target, score.runs, remainingBalls),
  };
}

export function matchSummary(match) {
  const recentBalls = match.recentBalls ?? [];
  return {
    ...match,
    ...chaseStats(match, match.currentInnings, match),
    ...activePlayers(match),
    recentBalls,
    recentSix: recentBalls.map(deliveryToken),
    lastResult: match.lastResult ?? null,
  };
}

function inningsCard(match, innings, balls) {
  const score = scoreInnings(balls);
  const batters = new Map();
  const bowlers = new Map();
  const boundaries = { fours: 0, sixes: 0, total: 0 };
  const extras = { wides: 0, noBalls: 0, other: 0, total: 0 };
  const fallOfWickets = [];
  const partnership = { runs: 0, balls: 0 };
  let runs = 0;
  let legalBalls = 0;

  function ensureBatter(id, name) {
    if (!batters.has(id)) {
      batters.set(id, {
        id,
        name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        out: false,
        dismissal: null,
      });
    }
    return batters.get(id);
  }

  // The engine swaps teams at the break. A non-striker can finish on zero balls.
  const current = innings === match.currentInnings;
  const roster = getRoster(current ? match.teamBatting : match.teamBowling, 'bat');
  if (!current && balls.length && balls[0].batterId === roster[0].id) {
    const replacements = score.wickets - Number(balls.at(-1).wicket);
    for (const player of roster.slice(0, 2 + replacements)) {
      ensureBatter(player.id, player.name);
    }
  }

  for (const ball of balls) {
    const extra = ball.totalRuns - ball.batterRuns;
    if (
      !Number.isSafeInteger(ball.batterRuns) ||
      ball.batterRuns < 0 ||
      extra < Number(ball.kind !== 'legal') ||
      (ball.kind === 'wide' && ball.batterRuns !== 0)
    ) {
      throw new TypeError('Invalid batter runs');
    }
    const batter = ensureBatter(ball.batterId, ball.batterName);
    if (!bowlers.has(ball.bowlerId)) {
      bowlers.set(ball.bowlerId, {
        id: ball.bowlerId,
        name: ball.bowlerName,
        legalBalls: 0,
        runsConceded: 0,
        wickets: 0,
      });
    }
    const bowler = bowlers.get(ball.bowlerId);
    runs += ball.totalRuns;
    partnership.runs += ball.totalRuns;
    extras.total += extra;
    if (ball.kind === 'legal') {
      legalBalls++;
      partnership.balls++;
      bowler.legalBalls++;
      extras.other += extra;
    } else if (ball.kind === 'wide') {
      extras.wides += extra;
    } else {
      extras.noBalls += extra;
    }
    bowler.runsConceded += ball.kind === 'legal' ? ball.batterRuns : ball.totalRuns;
    batter.runs += ball.batterRuns;
    if (ball.kind !== 'wide') batter.balls++;
    if (ball.batterRuns === 4) {
      batter.fours++;
      boundaries.fours++;
    }
    if (ball.batterRuns === 6) {
      batter.sixes++;
      boundaries.sixes++;
    }

    if (ball.wicket) {
      const id = ball.dismissedBatterId ?? batter.id;
      const dismissed =
        batters.get(id) ?? ensureBatter(id, roster.find((player) => player.id === id)?.name ?? id);
      dismissed.out = true;
      dismissed.dismissal = {
        kind: ball.dismissalKind,
        bowlerId: bowler.id,
        bowlerName: bowler.name,
        seq: ball.seq,
      };
      if (['caught', 'bowled', 'lbw', 'stumped', 'hit-wicket'].includes(ball.dismissalKind))
        bowler.wickets++;
      fallOfWickets.push({
        wicket: fallOfWickets.length + 1,
        score: runs,
        overs: formatOvers(legalBalls),
        dismissedBatterId: dismissed.id,
        dismissedBatterName: dismissed.name,
        dismissalKind: ball.dismissalKind,
        bowlerId: bowler.id,
        bowlerName: bowler.name,
        seq: ball.seq,
      });
      partnership.runs = 0;
      partnership.balls = 0;
    }
  }

  if (current) {
    for (const index of [match.strikerIndex, match.nonStrikerIndex]) {
      const player = roster[index];
      if (player) ensureBatter(player.id, player.name);
    }
  }
  boundaries.total = boundaries.fours + boundaries.sixes;
  return {
    innings,
    ...score,
    ...chaseStats(match, innings, score),
    batters: Array.from(batters.values(), (batter) => ({
      ...batter,
      strikeRate: batter.balls ? (batter.runs * 100) / batter.balls : null,
    })),
    bowlers: Array.from(bowlers.values(), (bowler) => ({
      ...bowler,
      overs: formatOvers(bowler.legalBalls),
      economy: runsPerOver(bowler.runsConceded, bowler.legalBalls),
    })),
    partnership,
    boundaries,
    extras,
    fallOfWickets,
    recentSix: balls.slice(-6).map(deliveryToken),
  };
}

export function matchScorecard({ match, gameBalls, recentResults }) {
  const players = activePlayers(match);
  const card = computeScorecard(match, gameBalls);
  function withTeams(innings, current) {
    return {
      ...innings,
      battingTeam: current ? match.teamBatting : match.teamBowling,
      bowlingTeam: current ? match.teamBowling : match.teamBatting,
      batters: innings.batters.map((batter) => ({
        ...batter,
        isStriker: current && batter.id === players.striker.id,
        isNonStriker: current && batter.id === players.nonStriker.id,
      })),
    };
  }
  return {
    matchId: match.id,
    currentGame: match.currentGame,
    lastSeq: match.lastSeq,
    ...players,
    ...withTeams(card, true),
    previousInnings: card.previousInnings && withTeams(card.previousInnings, false),
    lastResult: recentResults[0] ?? null,
    recentResults,
  };
}

// Supply the complete game history. Filtering creates a private array before sorting.
export function computeScorecard(match, gameBalls) {
  const balls = gameBalls
    .filter(
      (ball) =>
        (ball.matchId == null || match.id == null || ball.matchId === match.id) &&
        (ball.gameNumber == null || ball.gameNumber === match.currentGame),
    )
    .sort((a, b) => a.seq - b.seq);
  const card = (innings) =>
    inningsCard(
      match,
      innings,
      balls.filter((ball) => ball.innings === innings),
    );
  return {
    ...card(match.currentInnings),
    previousInnings: match.currentInnings === 2 ? card(1) : null,
  };
}
