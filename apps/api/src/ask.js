// Ask the match. The model only chooses which allowed question was asked: it never sees a
// statistic and never writes a word of the answer. The server fills a fixed sentence.
import { AiUnavailable } from './ai.js';
import { getRoster, TEAM_ROSTERS } from './engine.js';
import { HttpError } from './http.js';
import { askPrompt } from './prompts.js';
import { AiError } from './providers.js';
import { matchScorecard } from './scorecard.js';

export const INTENTS = [
  'top_scorer',
  'most_wickets',
  'sixes',
  'required_rate',
  'previous_over',
  'partnership',
  'highest_strike_rate',
  'score',
  'run_rate',
  'boundaries',
  'target',
  'last_ball',
  'last_result',
  'at_crease',
  'player_stats',
  'unsupported',
];

export const REFUSAL =
  'I can only answer questions about this live match: the score, top scorer, most wickets, ' +
  "sixes and boundaries, strike rate, a player's figures, partnership, run rate, required " +
  'rate, target, previous over, last ball, who is batting and the last result.';
export const UNAVAILABLE =
  "I can't work out that question right now. Try again shortly, or pick one of the suggested questions.";

// Whole questions, never keywords: "top scorer in IPL 2016" must not be answered. These need
// no AI, so they work during an outage and cost nothing.
const PHRASINGS = {
  top_scorer: [
    'who is the highest run scorer',
    'who is the top scorer',
    'whos the top scorer',
    'who has scored the most runs',
    'highest run scorer',
    'top scorer',
  ],
  most_wickets: [
    'who has taken the most wickets',
    'who has the most wickets',
    'who took the most wickets',
    'most wickets',
  ],
  sixes: ['how many sixes have been hit', 'how many sixes', 'number of sixes'],
  required_rate: [
    'what is the required run rate',
    'whats the required run rate',
    'what is the required rate',
    'required run rate',
    'required rate',
  ],
  previous_over: [
    'how many runs were scored in the previous over',
    'how many runs were scored in the last over',
    'how many runs in the previous over',
    'how many runs in the last over',
  ],
  partnership: [
    'what is the current partnership',
    'whats the current partnership',
    'current partnership',
    'partnership',
  ],
  highest_strike_rate: [
    'who has the highest strike rate',
    'who has the best strike rate',
    'highest strike rate',
  ],
  score: ['what is the score', 'whats the score', 'what is the current score', 'score'],
  run_rate: [
    'what is the current run rate',
    'whats the current run rate',
    'what is the run rate',
    'current run rate',
    'run rate',
  ],
  boundaries: ['how many boundaries', 'how many boundaries have been hit', 'boundaries'],
  target: ['what is the target', 'whats the target', 'target'],
  last_ball: ['what happened on the last ball', 'what was the last ball', 'last ball'],
  last_result: ['who won the last game', 'who won the last match', 'last result'],
  at_crease: ['who is batting', 'who is batting now', 'who is on strike', 'who is at the crease'],
};

const KNOWN = new Map(
  Object.entries(PHRASINGS).flatMap(([intent, list]) => list.map((text) => [text, intent])),
);

export function knownIntent(question) {
  const plain = question
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[\p{P}\s]+/gu, ' ')
    .trim()
    .replace(/ (in this (match|game)|so far)$/, '');
  return KNOWN.get(plain) ?? null;
}

export function rosterPlayers(match) {
  return [...getRoster(match.teamBatting, 'bat'), ...getRoster(match.teamBowling, 'bowl')];
}

// The model's answer, checked again here because a gateway may ignore the schema.
function readChoice(value, players) {
  const intent = value?.intent;
  const id = value?.player ?? 'none';
  const player = players.find((entry) => entry.id === id);
  if (!INTENTS.includes(intent) || (id !== 'none' && !player)) return undefined;
  if (intent === 'player_stats' && !player) return undefined;
  return { intent, player: player?.name ?? null };
}

// Returns { intent, player }, where player is a roster name or null.
export async function classify(ai, question, players) {
  if (!ai) throw new HttpError(503, UNAVAILABLE);
  try {
    const { value } = await ai.generate({
      feature: 'ask',
      prompt: askPrompt(question, players, INTENTS),
      validate: (answer) => readChoice(answer, players),
      // Two hanging attempts at the primary still leave time for the fallback.
      timeoutMs: 3000,
      deadlineMs: 9000,
    });
    return value;
  } catch (error) {
    // The provider refused to even read it.
    if (error instanceof AiError && error.code === 'blocked') return { intent: 'unsupported' };
    if (error instanceof AiUnavailable) throw new HttpError(503, UNAVAILABLE);
    throw error;
  }
}

// Each team bats once and bowls once in a game, so no name appears twice in either list.
function wholeGame(card) {
  const innings = card.previousInnings ? [card.previousInnings, card] : [card];
  return {
    batters: innings.flatMap((each) => each.batters),
    bowlers: innings.flatMap((each) => each.bowlers),
    fours: innings.reduce((sum, each) => sum + each.boundaries.fours, 0),
    sixes: innings.reduce((sum, each) => sum + each.boundaries.sixes, 0),
  };
}

// Everyone who shares the highest value.
function leaders(rows, value) {
  const best = Math.max(...rows.map(value));
  return rows.filter((row) => value(row) === best);
}

function chase(card) {
  if (card.target === null) return { target: null };
  return {
    target: card.target,
    team: card.battingTeam,
    needed: Math.max(0, card.target - card.runs),
    balls: card.remainingBalls,
    rate: card.requiredRunRate?.toFixed(2) ?? null,
  };
}

// A word, so that it adds no number to the facts.
const INNINGS = { 1: 'first', 2: 'second' };

// The values each sentence is filled with. Nothing else may appear in it.
const FACTS = {
  top_scorer({ game }) {
    const scorers = game.batters.filter((batter) => batter.runs > 0);
    const best = leaders(scorers, (batter) => batter.runs);
    return { names: best.map((batter) => batter.name), runs: best[0]?.runs };
  },
  most_wickets({ game }) {
    const takers = game.bowlers.filter((bowler) => bowler.wickets > 0);
    const best = leaders(takers, (bowler) => bowler.wickets);
    return { names: best.map((bowler) => bowler.name), wickets: best[0]?.wickets };
  },
  highest_strike_rate({ game }) {
    const faced = game.batters.filter((batter) => batter.balls > 0);
    const best = leaders(faced, (batter) => batter.strikeRate).filter((batter) => batter.runs > 0);
    return {
      faced: faced.length > 0,
      batters: best.map(({ name, runs, balls, strikeRate }) => ({
        name,
        runs,
        balls,
        strikeRate: strikeRate.toFixed(2),
      })),
    };
  },
  sixes: ({ game }) => ({ sixes: game.sixes }),
  boundaries: ({ game }) => ({ fours: game.fours, sixes: game.sixes }),
  player_stats({ game }, name) {
    const batter = game.batters.find((row) => row.name === name);
    const bowler = game.bowlers.find((row) => row.name === name);
    return {
      name,
      batting: batter?.balls
        ? { runs: batter.runs, balls: batter.balls, fours: batter.fours, sixes: batter.sixes }
        : null,
      bowling: bowler
        ? { overs: bowler.overs, wickets: bowler.wickets, runs: bowler.runsConceded }
        : null,
    };
  },
  partnership: ({ card }) => ({
    runs: card.partnership.runs,
    balls: card.partnership.balls,
    names: [card.striker.name, card.nonStriker.name],
  }),
  at_crease: ({ card }) => ({ names: [card.striker.name, card.nonStriker.name] }),
  score: ({ card }) => ({
    team: card.battingTeam,
    runs: card.runs,
    wickets: card.wickets,
    overs: card.overs,
  }),
  run_rate: ({ card }) => ({ rate: card.runRate?.toFixed(2) ?? null }),
  required_rate: ({ card }) => chase(card),
  target: ({ card }) => chase(card),
  previous_over({ card, balls }) {
    const over = Math.floor(card.legalBalls / 6);
    const inOver = balls.filter(
      (ball) => ball.innings === card.innings && ball.overNumber === over,
    );
    return { over, runs: inOver.reduce((sum, ball) => sum + ball.totalRuns, 0) };
  },
  last_ball({ balls }) {
    const ball = balls.at(-1);
    if (!ball) return { ball: null };
    const { bowlerName, batterName, kind, totalRuns, wicket } = ball;
    return { ball: { bowlerName, batterName, kind, totalRuns, wicket } };
  },
  last_result({ card }) {
    if (!card.lastResult) return { result: null };
    const { winner, margin, outcome, firstRuns } = card.lastResult;
    return { result: { winner, margin, outcome, firstRuns } };
  },
};

export function facts(snapshot, intent, player) {
  const card = matchScorecard(snapshot);
  const balls = [...snapshot.gameBalls].sort((a, b) => a.seq - b.seq);
  const found = FACTS[intent]({ card, balls, game: wholeGame(card) }, player);
  // Named in the sentence, because the match may have moved on when the fan reads it.
  return { intent, match: card.currentGame, innings: INNINGS[card.innings], ...found };
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const runs = (count) => plural(count, 'run');
const balls = (count) => plural(count, 'ball');
const fours = (count) => plural(count, 'four');
const sixes = (count) => plural(count, 'six', 'sixes');
const wickets = (count) => plural(count, 'wicket');
const listed = (items) =>
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

// There is no target only while the first innings is being played.
const NO_TARGET = 'in the first innings: the target is set when it ends.';

function reachedOrOutOfBalls({ innings, target, needed, balls: left }) {
  if (needed === 0) return `The target of ${target} has been reached in the ${innings} innings.`;
  if (left === 0) {
    return `There are no legal balls left in the ${innings} innings to reach the target of ${target}.`;
  }
  return null;
}

const SENTENCES = {
  top_scorer({ match, names, runs: most }) {
    if (!names.length) return `Nobody has scored a run off the bat yet in Match ${match}.`;
    const each = names.length > 1 ? ' each' : '';
    return `Top scorer in Match ${match}: ${listed(names)}, with ${runs(most)}${each}.`;
  },
  most_wickets({ match, names, wickets: most }) {
    if (!names.length) return `Nobody has taken a wicket yet in Match ${match}.`;
    const each = names.length > 1 ? ' each' : '';
    return `Most wickets in Match ${match}: ${listed(names)}, with ${wickets(most)}${each}.`;
  },
  highest_strike_rate({ match, faced, batters }) {
    if (!faced) return `No batter has faced a ball yet in Match ${match}.`;
    if (!batters.length) return `Nobody has scored a run off the bat yet in Match ${match}.`;
    const each = batters.map(
      (batter) =>
        `${batter.name}, ${batter.strikeRate} (${runs(batter.runs)} off ${balls(batter.balls)})`,
    );
    return `Highest strike rate in Match ${match}: ${each.join('; ')}.`;
  },
  sixes: (found) => `Sixes hit in Match ${found.match}: ${sixes(found.sixes)}.`,
  boundaries: (found) =>
    `Boundaries in Match ${found.match}: ${fours(found.fours)} and ${sixes(found.sixes)}.`,
  player_stats({ match, name, batting, bowling }) {
    const bat = batting
      ? `has scored ${runs(batting.runs)} off ${balls(batting.balls)} ` +
        `(${fours(batting.fours)}, ${sixes(batting.sixes)})`
      : 'has not faced a ball';
    const bowl = bowling
      ? `has taken ${wickets(bowling.wickets)} for ${runs(bowling.runs)} in ${bowling.overs} overs`
      : 'has not bowled';
    return `In Match ${match}, ${name} ${bat} and ${bowl}.`;
  },
  partnership: (found) =>
    `The current partnership in the ${found.innings} innings is ${runs(found.runs)} off ${balls(found.balls)}, ` +
    `between ${listed(found.names)}.`,
  at_crease: ({ innings, names: [striker, other] }) =>
    `At the crease in the ${innings} innings: ${striker} (on strike) and ${other}.`,
  score: (found) =>
    `${found.team} are ${found.runs}/${found.wickets} after ${found.overs} overs in the ${found.innings} innings.`,
  run_rate: ({ innings, rate }) =>
    rate === null
      ? `There is no run rate in the ${innings} innings yet: no legal ball has been bowled.`
      : `The run rate in the ${innings} innings is ${rate} runs per over.`,
  required_rate(found) {
    if (found.target === null) return `There is no required run rate ${NO_TARGET}`;
    return (
      reachedOrOutOfBalls(found) ??
      `The required run rate in the ${found.innings} innings is ${found.rate}: ${found.team} need ` +
        `${runs(found.needed)} from ${balls(found.balls)}.`
    );
  },
  target(found) {
    if (found.target === null) return `There is no target ${NO_TARGET}`;
    return (
      reachedOrOutOfBalls(found) ??
      `The target in the ${found.innings} innings is ${found.target}: ${found.team} need ` +
        `${runs(found.needed)} from ${balls(found.balls)}.`
    );
  },
  previous_over: ({ innings, over, runs: scored }) =>
    over === 0
      ? `No over has been completed yet in the ${innings} innings.`
      : `${runs(scored)} came from the previous over (over ${over} of the ${innings} innings), extras included.`,
  last_ball({ match, ball }) {
    if (!ball) return `No ball has been bowled yet in Match ${match}.`;
    const kind = ball.kind === 'legal' ? '' : ` (${ball.kind})`;
    const what = ball.wicket ? 'a wicket' : `${runs(ball.totalRuns)}${kind}`;
    return `Last ball in Match ${match}: ${ball.bowlerName} to ${ball.batterName}, ${what}.`;
  },
  last_result({ result }) {
    if (!result) return 'No game has been completed yet.';
    if (!result.winner) {
      return `The last completed game was tied, with ${runs(result.firstRuns)} to each team.`;
    }
    // The outcome is stored as "runs" or "wickets".
    const margin = plural(result.margin, result.outcome.slice(0, -1));
    return `${result.winner} won the last completed game by ${margin}.`;
  },
};

export function sentence(found) {
  return SENTENCES[found.intent](found);
}

const NUMBER = /\d+(?:\.\d+)?/g;
const ROSTER_NAMES = Object.values(TEAM_ROSTERS)
  .flat()
  .map((player) => player.name);

function valuesOf(value) {
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(valuesOf);
  return [String(value)];
}

// The last guard against a wrong template: every number and player name must be a fact.
export function verifyAnswer(answer, { match, ...found }) {
  const values = valuesOf(found);
  // A label, not a statistic: its number must not make the same number true elsewhere.
  const claims = answer.replace(`Match ${match}`, '');
  const numbers = new Set(values.flatMap((value) => value.match(NUMBER) ?? []));
  return (
    (claims.match(NUMBER) ?? []).every((number) => numbers.has(number)) &&
    ROSTER_NAMES.every((name) => !answer.includes(name) || values.includes(name))
  );
}

// `write` is replaced only by a test, to prove that a wrong sentence is never sent.
export function answerFrom(snapshot, { intent, player }, logger = console, write = sentence) {
  if (intent === 'unsupported') return REFUSAL;
  const found = facts(snapshot, intent, player);
  const answer = write(found);
  if (!verifyAnswer(answer, found)) {
    logger?.error?.(`Ask the match: the ${intent} answer did not match its facts`);
    throw new HttpError(503, UNAVAILABLE);
  }
  return answer;
}

export const ASK_LIMIT = 20;
export const ASK_WINDOW_MS = 60_000;

// Counts AI questions per address, in memory: it protects the AI quota of this one process.
export function createAskLimiter({ now = Date.now, maxClients = 10_000 } = {}) {
  // Address to the times of its questions, least recently counted first.
  const asked = new Map();

  function dropOld(time) {
    for (const [ip, times] of asked) {
      if (times.at(-1) > time - ASK_WINDOW_MS && asked.size <= maxClients) break;
      asked.delete(ip);
    }
  }

  return {
    // Returns 0 when the question is allowed, or the milliseconds to wait.
    take(ip) {
      const time = now();
      const times = (asked.get(ip) ?? []).filter((at) => at > time - ASK_WINDOW_MS);
      if (times.length >= ASK_LIMIT) return times[0] + ASK_WINDOW_MS - time;
      asked.delete(ip);
      asked.set(ip, [...times, time]);
      dropOld(time);
      return 0;
    },
    size: () => asked.size,
  };
}
