import { useState, useEffect, useRef } from 'react';
import { openOver } from '../../api/src/predictions.js';
import { request } from './useMatch.js';

const SPREAD_MS = 1000;

const overKey = (p) => p.game + '-' + p.innings + '-' + p.over;
export const bucketLabel = (bucket) => bucket.replace('-', '–');
export const resultLabel = (p) =>
  p.status === 'pending'
    ? 'Waiting'
    : p.status === 'void'
      ? 'Void: over cut short'
      : (p.points > 0 ? '+' : '') + p.points + ' pts';

// A board read before another one never replaces it, however late it arrives.
const newer = (old, next) => (old && old.asOf > next.asOf ? old : next);

// Newest over first. Rows of `next` win over rows of `old` for the same over.
function merge(old, next) {
  const rows = new Map([...old, ...next].map((p) => [overKey(p), p]));
  return [...rows.values()].sort(
    (a, b) => b.game - a.game || b.innings - a.innings || b.over - a.over,
  );
}

// Loads one thing, never twice at once: asking during a load makes one more load after it.
// `soon` waits a random moment, so hundreds of fans told the same news do not ask together.
export function loader(load) {
  let timer = null,
    busy = false,
    again = false,
    stopped = false;
  async function now() {
    clearTimeout(timer);
    timer = null;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    await load();
    busy = false;
    if (again && !stopped) {
      again = false;
      soon();
    }
  }
  function soon() {
    timer ??= setTimeout(now, Math.random() * SPREAD_MS);
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
  }
  return { now, soon, stop };
}

// Everything that belongs to one account, so the next one never sees it.
const empty = (token) => ({
  token,
  list: null,
  listFailed: false,
  me: null,
  sending: {},
  problem: null,
  news: '',
});

// The fan's side of the match: the open over, their predictions and the leaderboard.
export function useFan({ id, state, status, joined, pushed, token, expire }) {
  const [board, setBoard] = useState(null);
  const [boardFailed, setBoardFailed] = useState(false);
  const [stored, setStored] = useState(() => empty(token));
  const [pick, setPick] = useState(null);
  const session = useRef(null);
  const waiting = useRef(new Set());
  const lastJoin = useRef(0);
  const own = stored.token === token ? stored : empty(token);
  const update = (change) =>
    setStored((old) => {
      const base = old.token === token ? old : empty(token);
      return { ...base, ...change(base) };
    });

  const { match, gameBalls } = state;
  const game = match.currentGame;
  const current = Math.floor(match.legalBalls / 6) + 1;
  // A wide or no-ball starts the over without counting as one of its balls.
  const started = gameBalls.some(
    (b) => b.innings === match.currentInnings && b.overNumber === current,
  );
  const open = status === 'Preview' ? null : openOver(match, started);
  const key = open ? overKey({ game, ...open }) : game + '-closed';

  const path = 'matches/' + encodeURIComponent(id);
  const headers = token ? { Authorization: 'Bearer ' + token } : {};

  useEffect(() => {
    let alive = true;
    // Answers for an account that has since signed out are dropped.
    async function get(what, use, fail) {
      try {
        const data = await request(path + what, { headers });
        if (alive) use(data);
      } catch (error) {
        if (!alive) return;
        // Signing out starts a new session, which reads the public board without the token.
        if (error.status === 401) expire();
        else fail();
      }
    }
    const boards = loader(() =>
      get(
        '/leaderboard',
        ({ me, ...next }) => {
          setBoard((old) => newer(old, next));
          setBoardFailed(false);
          update(() => ({ me: { row: me, game: next.game } }));
        },
        () => setBoardFailed(true),
      ),
    );
    const predictions = loader(() =>
      get(
        '/predictions',
        // A list read before a prediction was accepted must not drop it.
        (data) =>
          update((mine) => ({
            list: merge(mine.list ?? [], data.predictions),
            listFailed: false,
          })),
        () => update(() => ({ listFailed: true })),
      ),
    );
    session.current = { boards, predictions, alive: () => alive };
    return () => {
      alive = false;
      boards.stop();
      predictions.stop();
    };
  }, [path, token]);

  useEffect(() => {
    if (pushed) setBoard((old) => newer(old, pushed));
  }, [pushed]);

  // Points and voids appear after a pushed board, a new over, innings or game. An innings that
  // ends in its last over leaves the open over as it was.
  useEffect(() => {
    if (!token || !joined) return;
    session.current.boards.soon();
    session.current.predictions.soon();
  }, [pushed, key, match.currentInnings]);

  // Once live, and after every reconnection, so that nothing pushed in between is missed.
  useEffect(() => {
    if (!joined) return;
    const rejoined = lastJoin.current > 0 && joined !== lastJoin.current;
    lastJoin.current = joined;
    // A quiet match reconnects all its fans together, so only the first read is immediate.
    const read = rejoined ? 'soon' : 'now';
    // A restored database is behind the board on screen: keep showing it, but take the next one.
    if (rejoined) setBoard((old) => (old && old.asOf > match.lastSeq ? { ...old, asOf: -1 } : old));
    session.current.boards[read]();
    if (token) session.current.predictions[read]();
  }, [joined, token]);

  useEffect(() => {
    const done = own.list?.find((p) => p.status !== 'pending' && waiting.current.has(overKey(p)));
    if (done) update(() => ({ news: 'Over ' + done.over + ' result: ' + resultLabel(done) }));
    waiting.current = new Set(own.list?.filter((p) => p.status === 'pending').map(overKey));
  }, [own.list]);

  const locked = open && own.list?.find((p) => overKey(p) === key);
  const selected = locked?.bucket ?? (pick?.key === key ? pick.bucket : null);

  function choose(bucket) {
    setPick({ key, bucket });
    update(() => ({ problem: null }));
  }

  // The answer belongs to the over it was sent for, even if the match has moved on.
  async function lock() {
    const sentFor = key,
      { innings, over } = open,
      bucket = selected,
      { predictions, alive } = session.current;
    const done = (mine) => ({ sending: { ...mine.sending, [sentFor]: false } });
    update((mine) => ({ sending: { ...mine.sending, [sentFor]: true }, problem: null }));
    try {
      const { prediction } = await request(path + '/predictions', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ innings, over, bucket }),
      });
      if (!alive()) return;
      update((mine) => ({
        ...done(mine),
        list: merge([prediction], mine.list ?? []),
        news: 'Prediction locked: ' + bucketLabel(bucket) + ' runs for over ' + over,
      }));
    } catch (error) {
      if (!alive()) return;
      if (error.status === 401) return expire();
      const text = error.status ? error.message : 'Could not reach the server. Try again.';
      const problem = { key: sentFor, over, text, status: error.status };
      update((mine) => ({ ...done(mine), problem }));
      if (error.status === 409) predictions.now();
    }
  }

  // A failure is out of date once the list shows that the prediction was stored after all. A 409
  // stays: it is the server's own word on the over, and is true either way.
  const refused = own.problem?.status === 409;
  const arrived = !refused && own.list?.some((p) => overKey(p) === own.problem?.key);

  // The row of the fan is only worth showing next to the board of the same game.
  const me = own.me && own.me.game === board?.game ? own.me.row : null;

  return {
    status,
    signedIn: !!token,
    game,
    open,
    // The over being bowled, when it has started and the open one is the one after it.
    running: started ? { over: current, ballsLeft: 6 - (match.legalBalls % 6) } : null,
    selected,
    locked,
    sending: !!own.sending[key],
    // Kept until the fan picks again: the over often moves on just after a rejection.
    problem: own.problem &&
      !arrived && {
        text:
          own.problem.key === key
            ? own.problem.text
            : 'Over ' + own.problem.over + ': ' + own.problem.text,
      },
    choose,
    lock,
    list: own.list,
    listFailed: own.listFailed,
    news: own.news,
    board,
    boardFailed,
    me,
    reloadBoard: () => session.current.boards.now(),
    reloadPredictions: () => session.current.predictions.now(),
  };
}
