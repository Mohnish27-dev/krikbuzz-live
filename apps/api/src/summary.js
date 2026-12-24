// The AI innings summary. The server works out what is true about a finished innings; the model
// only picks three of those facts and writes a sentence around each, with {fact} where the fact
// goes. So no number or name in a highlight comes from the model.
import { holdsName, NUMBER_WORDS, ownWords, UNSTORED_WORDS, words } from './commentary.js';
import { computeScorecard } from './scorecard.js';

const HIGHLIGHTS = 3;

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const runs = (count) => plural(count, 'run');
const listed = (items) =>
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

// Everyone who shares the highest value. Nobody when the list is empty.
function leaders(rows, value) {
  const best = Math.max(...rows.map(value));
  return rows.filter((row) => value(row) === best);
}

// The kind says which claim words a sentence about the fact may use.
const fact = (id, text, kind = id) => ({ id, kind, text });

function totalFact({ runs: scored, wickets, overs }) {
  if (wickets === 10) return fact('total', `${scored} all out in ${overs} overs`, 'all-out');
  if (wickets === 0) {
    const text = `a total of ${runs(scored)} without loss in ${overs} overs`;
    return fact('total', text, 'no-wicket');
  }
  return fact('total', `${runs(scored)} for ${plural(wickets, 'wicket')} in ${overs} overs`);
}

function topScorerFact(batters) {
  const best = leaders(
    batters.filter((batter) => batter.runs > 0),
    (batter) => batter.runs,
  );
  if (best.length === 0) return null;
  const names = listed(best.map((batter) => batter.name));
  const text =
    best.length === 1
      ? `a top score of ${runs(best[0].runs)} by ${names}`
      : `a shared top score of ${runs(best[0].runs)} each by ${names}`;
  return fact('top_scorer', text);
}

function strikeRateFact(batters) {
  const best = leaders(
    batters.filter((batter) => batter.runs > 0),
    (batter) => batter.strikeRate,
  );
  if (best.length === 0) return null;
  const each = best.map(
    (batter) => `${batter.name} with ${runs(batter.runs)} off ${plural(batter.balls, 'ball')}`,
  );
  return fact('strike_rate', `the quickest scoring, by ${listed(each)}`);
}

function wicketsFact(bowlers) {
  const best = leaders(
    bowlers.filter((bowler) => bowler.wickets > 0),
    (bowler) => bowler.wickets,
  );
  if (best.length === 0) return null;
  const each = best.length > 1 ? ' each' : '';
  const names = listed(best.map((bowler) => bowler.name));
  return fact('most_wickets', `${plural(best[0].wickets, 'wicket')}${each} for ${names}`);
}

function bestOverFact(balls) {
  const overs = new Map();
  for (const { overNumber, totalRuns } of balls) {
    overs.set(overNumber, (overs.get(overNumber) ?? 0) + totalRuns);
  }
  const best = leaders([...overs], ([, scored]) => scored);
  const numbers = listed(best.map(([number]) => number));
  const where = best.length === 1 ? `in over ${numbers}` : `in each of overs ${numbers}`;
  return fact('best_over', `${runs(best[0][1])} ${where}, the most in any over`);
}

// The runs between one wicket and the next, extras included.
function partnershipFact(balls) {
  let best = 0;
  let current = 0;
  for (const ball of balls) {
    current += ball.totalRuns;
    best = Math.max(best, current);
    if (ball.wicket) current = 0;
  }
  return fact('partnership', `a best partnership of ${runs(best)}`);
}

// A row of game_results. Only the second innings decides a game.
function resultFact({ outcome, winner, margin, firstRuns }) {
  if (outcome === 'tie') {
    return fact('result', `a tie, with ${runs(firstRuns)} to each side`, 'tied');
  }
  // The outcome is stored as "runs" or "wickets".
  const text = `a win for ${winner} by ${plural(margin, outcome.slice(0, -1))}`;
  return fact('result', text, outcome === 'wickets' ? 'chased' : 'defended');
}

// `balls` are all the balls of one finished innings, in order; `result` is the game's result
// for a second innings. Facts that do not apply are left out. The total, the best over and the
// partnership always apply, so there are never fewer than three.
export function inningsFacts(balls, result = null) {
  const [{ gameNumber, innings }] = balls;
  const card = computeScorecard({ currentGame: gameNumber, currentInnings: innings }, balls);
  const { fours, sixes } = card.boundaries;
  const extras = card.extras.total;
  const dots = balls.filter((ball) => ball.kind === 'legal' && ball.totalRuns === 0).length;
  return [
    totalFact(card),
    topScorerFact(card.batters),
    strikeRateFact(card.batters),
    wicketsFact(card.bowlers),
    fours > 0 && fact('fours', `${plural(fours, 'four')} off the bat`),
    sixes > 0 && fact('sixes', `${plural(sixes, 'six', 'sixes')} off the bat`),
    bestOverFact(balls),
    extras > 0 && fact('extras', `${runs(extras)} in extras`),
    partnershipFact(balls),
    dots > 0 && fact('dots', plural(dots, 'dot ball')),
    result && resultFact(result),
  ].filter(Boolean);
}

// Never allowed, on top of what commentary also refuses: history we do not have, how a batter
// got out, what kind of extra it was, and roles and phases of play, which no fact says. Nor who
// won or how the chase went: the fact says it, and "A failed chase: a win by 9 wickets" is false.
const NEVER = words(`
  ${NUMBER_WORDS}, ${UNSTORED_WORDS}, half, ever, history, historic, season, tournament, career,
  unbeaten, not out, wide, wides, no ball, noball, caught, catch, catches, lbw, stumps, stumped,
  stumping, timber, castled, bye, byes, leg bye, leg byes, overthrow, overthrows, penalty,
  fifties, hundreds, fifer, powerplay, death overs, middle overs, captain, skipper, spinner,
  spinners, seamer, seamers, pacer, pacers, carried his bat, unbroken, opening, opener, openers,
  top order, middle order, tail, debut, rain, player of the,
  win, wins, won, winning, winner, winners, victory, victorious, triumph, beat, beats, beaten,
  defeat, defeats, defeated, lose, loses, losing, lost, chase, chases, chased, chasing, chasers,
  target, successful, succeeded, failed, defend, defends, defended, defending, overhaul,
  overhauled, short of, up short, fell short, falls short, knocked off, seal, seals, sealed,
  clinch, clinches, clinched, cost, costs, not enough, too much, super over,
  home, went down, secured, needed, saving, turned the game, of the match, yet, playoffs,
  qualified, triumphed, prevail, prevailed, victor, victors, loser, losers, unsuccessful,
  insufficient, over the line, across the line, agonisingly, overtaken, dead heat, trio, quartet,
  quarter, dozens, nineties, ducks, romped, thrashed, thrashing, of the day, nobody
`);

// Ordinary phrases that hold a refused word but claim nothing. Removed before the checks.
const HARMLESS =
  /\b(?:(?:stand|stands|stood|standing) out|high point|talking point|set the pace|final (?:total|score|tally))\b/g;

const WICKETS = ['most_wickets', 'total', 'all-out'];

// Allowed only in the sentence about a fact of one of these kinds.
const CLAIMS = [
  [words('four, fours'), ['fours']],
  [words('six, sixes, maximum, maximums'), ['sixes']],
  [words('boundary, boundaries, rope, ropes, fence'), ['fours', 'sixes']],
  [words('dot, dots, runless'), ['dots']],
  [words('extra, extras'), ['extras']],
  [words('partnership, partnerships'), ['partnership']],
  [words('strike rate'), ['strike_rate']],
  [words('wicket, wickets, dismissed, dismissal, dismissals, dismisses'), WICKETS],
  [words('out, gone'), ['most_wickets', 'all-out']],
  [words('bowled'), ['most_wickets', 'all-out', 'best_over', 'dots']],
  [words('all out, bowled out, collapse, collapsed, skittled'), ['all-out']],
  [words('unscathed'), ['no-wicket']],
  [words('loss'), ['no-wicket']], // as in "without loss"
  [words('tie, tied, ties, level, draw, drawn'), ['tied']],
];

// The finished highlight, or undefined when the model's line cannot be trusted.
function checkHighlight(line, { kind, text }) {
  if (typeof line !== 'string') return undefined;
  const trimmed = line.trim();
  const found = ownWords(trimmed, ['fact']);
  if (found === undefined) return undefined;
  const own = found.replace(HARMLESS, '|');
  if (NEVER.test(own) || holdsName(trimmed, own)) return undefined;
  if (CLAIMS.some(([pattern, kinds]) => pattern.test(own) && !kinds.includes(kind))) {
    return undefined;
  }
  const filled = trimmed.replace('{fact}', () => text);
  return filled[0].toUpperCase() + filled.slice(1);
}

// The three highlights, or undefined when any part of the model's answer is wrong.
export function checkHighlights(answer, facts) {
  const chosen = answer?.highlights;
  if (!Array.isArray(chosen) || chosen.length !== HIGHLIGHTS) return undefined;
  if (new Set(chosen.map((entry) => entry?.fact)).size !== HIGHLIGHTS) return undefined;
  const lines = chosen.map((entry) => {
    const known = facts.find(({ id }) => id === entry?.fact);
    return known && checkHighlight(entry.line, known);
  });
  return lines.every(Boolean) ? lines : undefined;
}
