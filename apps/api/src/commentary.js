// AI commentary rules. The model never writes a name, a number or the outcome: it returns a
// line with placeholders, and the server fills them from the stored ball.
import { TEAM_ROSTERS } from './engine.js';

const MAX_LENGTH = 160;

const runCount = (count) => `${count} ${count === 1 ? 'run' : 'runs'}`;

// What {result} is filled with.
export function resultText({ kind, totalRuns, batterRuns, wicket, dismissalKind }) {
  if (wicket) return `OUT, ${dismissalKind}`;
  const boundary = { 4: 'FOUR', 6: 'SIX' }[batterRuns];
  if (kind !== 'legal') {
    // The first run of a wide or no-ball is the penalty itself.
    const extra = totalRuns - 1;
    return extra === 0 ? `a ${kind}` : `a ${kind} and ${boundary ?? runCount(extra)}`;
  }
  return boundary ?? (totalRuns === 0 ? 'no run' : runCount(totalRuns));
}

// Letters and plain punctuation only. This also refuses digits, markdown, emoji, double
// quotes and other scripts.
const PLAIN = /^[A-Za-z ,.!?;:'’\-–—{}]+$/;
const LINK = /[a-z]\.[a-z]|www|http/i;
const QUOTED = /^['’]|['’]$/;

// A pattern that finds any of these words or phrases, given in lower case.
export const words = (list) =>
  new RegExp(
    `\\b(?:${list
      .trim()
      .split(/\s*,\s*/)
      .join('|')})\\b`,
  );

export const NUMBER_WORDS = `
  zero, nil, nought, one, two, three, five, seven, eight, nine, ten, eleven, twelve, \\w+teen,
  twenty, thirty, forty, fifty, sixty, seventy, eighty, ninety, hundred, thousand, dozen,
  single, singles, double, doubles, triple, couple, pair, brace, duck, ton, century, centuries,
  hat trick, hattrick, once, twice, thrice, first, second, third, fourth, fifth, sixth
`;

// What we do not store: history, reviews, shots, fielding.
export const UNSTORED_WORDS = `
  free hit, review, reviews, reviewed, drs, appeal, appeals, drop, drops, dropped, milestone,
  record, records, last, final, again, another, back to back, in a row, streak, consecutive,
  maiden, cover, covers, point, mid on, mid off, midwicket, mid wicket, slip, slips, gully,
  long on, long off, long leg, fine leg, square, leg side, off side, on side, deep, backward,
  keeper, wicketkeeper, sweeper, fielder, fielders, straight, down the ground,
  drive, drives, driven, pull, pulls, pulled, sweep, sweeps, swept, hook, hooks, hooked, cut,
  cuts, edge, edges, edged, flick, flicks, flicked, loft, lofts, lofted, yorker, bouncer,
  full toss, spin, pace, seam, swing, swings, nick, nicks, nicked, glove, gloves, pad, pads,
  helmet, blow, miss, misses, missed, beaten, crowd, shout, shouts, survive, survives, survived,
  not out, run out, behind, opening over, opener, openers, personal best, golden
`;

// Never allowed. The second group are words about more than this one ball.
const NEVER = words(`
  ${NUMBER_WORDS}, ${UNSTORED_WORDS},
  fours, sixes, boundaries, win, wins, won, winning, winner, victory, match, chase, target,
  partnership
`);

// Allowed only on a ball they are true of.
const CLAIMS = [
  [words('four'), (ball) => ball.batterRuns === 4],
  [words('six, maximum'), (ball) => ball.batterRuns === 6],
  [words('strikes, struck'), (ball) => ball.wicket || [4, 6].includes(ball.batterRuns)],
  [words('the stands, orbit'), (ball) => ball.batterRuns === 6],
  [
    words(`
      boundary, rope, ropes, fence, the park, smash, smashes, smashed, blast, blasts, blasted,
      launch, launches, launched, hammer, hammers, hammered, slam, slams, slammed
    `),
    (ball) => [4, 6].includes(ball.batterRuns),
  ],
  [
    words(`
      out, wicket, wickets, gone, depart, departs, departed, dismiss, dismissed, dismissal,
      dismisses, walks, walk back, remove, removes, removed, has to go, must go, pavilion,
      dressing room, breakthrough, rid of, packing, trudges, perishes, has his man, scalp,
      undone, falls, fallen, celebrate, celebrates, celebrating
    `),
    (ball) => ball.wicket,
  ],
  [words('caught, catch, catches, holes'), (ball) => ball.dismissalKind === 'caught'],
  [
    words('bowled, stumps, bails, timber, castled, knocks over, cleans up, rattles'),
    (ball) => ball.dismissalKind === 'bowled',
  ],
  [words('lbw, leg before, trap, traps, trapped'), (ball) => ball.dismissalKind === 'lbw'],
  [words('stump, stumped, stumping'), (ball) => ball.dismissalKind === 'stumped'],
  [words('wide, wides'), (ball) => ball.kind === 'wide'],
  [words('no ball, noball'), (ball) => ball.kind === 'no-ball'],
  [words('extra, extras'), (ball) => ball.kind !== 'legal'],
  // Not "runs in" or "runs up": that is the bowler before the ball, whatever came of it.
  // The first run of a wide or no-ball is a penalty that nobody ran.
  [
    /\b(?:run|runs|ran|running)\b(?! (?:in|up)\b)/,
    (ball) => ball.totalRuns > (ball.kind === 'legal' ? 0 : 1),
  ],
  [words('dot, runless'), (ball) => ball.totalRuns === 0],
];

// Our data holds only initials, but the model may know the players' first names.
const FIRST_NAMES = words(`
  rohit, ishan, suryakumar, tilak, hardik, tim, mohammad, gerald, jasprit, piyush, akash,
  virat, faf, rajat, glenn, cameron, dinesh, mahipal, karn, mohammed, yash, lockie
`);

// A capital inside a sentence is a name too, of someone no list here knows.
const INVENTED_NAME = /[a-z},;'’] [A-Z]/;

// Every player by surname, and both teams.
const NAMES = words(
  Object.entries(TEAM_ROSTERS)
    .flatMap(([team, players]) => [
      ...team.split(' '),
      ...players.map(({ name }) => name.slice(name.indexOf(' ') + 1)),
    ])
    .join(',')
    .toLowerCase(),
);

// `text` as the model wrote it, `own` as ownWords returns it.
export const holdsName = (text, own) =>
  NAMES.test(own) || FIRST_NAMES.test(own) || INVENTED_NAME.test(text);

// The model's own words in lower case, with hyphens and punctuation turned into single spaces
// and each placeholder into "|". Undefined unless the line is short plain text holding each of
// the placeholders (given in alphabetical order) exactly once.
export function ownWords(text, placeholders) {
  if (text.length > MAX_LENGTH) return undefined;
  if (!PLAIN.test(text) || LINK.test(text) || QUOTED.test(text)) return undefined;
  const found = text.match(/\{[^{}]*\}/g) ?? [];
  if (found.sort().join() !== placeholders.map((name) => `{${name}}`).join()) return undefined;
  if (/[{}]/.test(text.replace(/\{[^{}]*\}/g, ''))) return undefined;
  return text
    .replace(/\{\w+\}/g, '|')
    .toLowerCase()
    .replace(/[^a-z|]+/g, ' ');
}

// The finished commentary, or undefined when the model's line cannot be trusted.
export function checkLine(line, ball) {
  if (typeof line !== 'string') return undefined;
  const text = line.trim().replace(/…/g, '...');
  const own = ownWords(text, ['batter', 'bowler', 'result']);
  if (own === undefined || NEVER.test(own) || holdsName(text, own)) return undefined;
  if (CLAIMS.some(([pattern, isTrue]) => pattern.test(own) && !isTrue(ball))) return undefined;

  const values = { batter: ball.batterName, bowler: ball.bowlerName, result: resultText(ball) };
  // A function, so that a "$" in a name is not read as a replacement pattern.
  const filled = text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
  return filled[0].toUpperCase() + filled.slice(1);
}
