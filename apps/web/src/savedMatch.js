import { cardFor, groupedOvers, resultText } from './cricket.js';

// The last score the server gave, kept for a visit without a connection. It is only ever shown:
// the live match is always loaded afresh, so this is never a replay cursor.
const KEY = 'krik-saved';
const VERSION = 1;
const KEPT = 3;
const SAVE_MS = 5000;

const isObject = (value) => value !== null && typeof value === 'object';

export function lastUpdated(iso, now = new Date()) {
  const at = new Date(iso);
  const day =
    at.toDateString() === now.toDateString()
      ? ''
      : at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) + ', ';
  return 'Last updated ' + day + at.toLocaleTimeString('en-GB');
}

// Stored data can be cut short, edited or written by another version, and the page must never
// break on it: a state counts only when the scorecard and the feed can be worked out from it.
function usable(state, id) {
  try {
    const { match, gameBalls, recentResults } = state;
    if (match.id !== id || Number.isNaN(Date.parse(match.updatedAt))) return false;
    // A missing team passes the scorecard and breaks the screen.
    if (typeof match.teamBatting !== 'string' || typeof match.teamBowling !== 'string')
      return false;
    if (![...gameBalls, ...recentResults].every(isObject)) return false;
    if (!gameBalls.every((ball) => typeof ball.batterName === 'string')) return false;
    const card = cardFor(state);
    groupedOvers(gameBalls);
    recentResults.forEach(resultText);
    return [card.runs, card.wickets, card.lastSeq, card.currentGame, match.oversPerInnings].every(
      Number.isInteger,
    );
  } catch {
    return false;
  }
}

// Newest first. Nothing on any doubt, and reading localStorage can itself throw.
function read() {
  try {
    const { version, matches } = JSON.parse(localStorage.getItem(KEY));
    return version === VERSION ? matches.filter(isObject) : [];
  } catch {
    return [];
  }
}

export function loadMatch(id) {
  const state = read().find((entry) => entry.id === id)?.state;
  return usable(state, id) ? state : null;
}

// For a screen that could not be drawn: kept data may be the reason, and a reload would read it
// again.
export function forgetMatches() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Blocked storage holds nothing to read either.
  }
}

export function saveMatch(id, state) {
  const matches = read();
  // Another tab may have saved a later score than this one holds.
  const old = matches.find((entry) => entry.id === id)?.state;
  if (usable(old, id) && Date.parse(old.match.updatedAt) > Date.parse(state.match.updatedAt))
    return;
  const next = [{ id, state }, ...matches.filter((entry) => entry.id !== id)].slice(0, KEPT);
  try {
    localStorage.setItem(KEY, JSON.stringify({ version: VERSION, matches: next }));
  } catch {
    // Full or blocked storage: the fan only misses the offline copy.
  }
}

// Saves at once, then at most every few seconds however fast the balls come. `flush` saves what
// is still waiting, for a page that is about to be hidden or left.
export function createSaver(id) {
  let waiting = null,
    timer = null,
    savedAt = -SAVE_MS;
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!waiting) return;
    saveMatch(id, waiting);
    waiting = null;
    savedAt = Date.now();
  }
  function keep(state) {
    waiting = state;
    const wait = savedAt + SAVE_MS - Date.now();
    if (wait <= 0) flush();
    else timer ??= setTimeout(flush, wait);
  }
  return { keep, flush };
}
