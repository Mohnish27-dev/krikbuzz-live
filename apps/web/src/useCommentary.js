import { useState, useEffect, useRef } from 'react';
import { request } from './useMatch.js';
import { loader } from './useFan.js';

// A saved line never changes, so history and pushes can arrive in either order.
function merge(old, rows) {
  return new Map([...old, ...rows.map((row) => [row.seq, row.text])]);
}

// The AI lines of the current game, by ball seq. A line can arrive before its ball.
export function useCommentary({ id, state, joined, subscribe }) {
  const [lines, setLines] = useState(() => new Map());
  // Lines up to the last game's final ball belong to balls that have left the feed.
  const since = state.recentResults[0]?.finalSeq ?? 0;
  const { lastSeq } = state.match;
  const reads = useRef(null);
  const from = useRef(since);
  const seen = useRef(lastSeq);
  const joinedBefore = useRef(false);
  const path = 'matches/' + encodeURIComponent(id) + '/commentary';

  useEffect(() => {
    let alive = true;
    const add = (rows) => setLines((old) => merge(old, rows));
    const loads = loader(async () => {
      try {
        const data = await request(path + '?since=' + from.current);
        if (alive) add(data.commentary);
      } catch {
        // The feed is complete without the lines. The next reconnect asks again.
      }
    });
    const unsubscribe = subscribe('commentary', (line) => add([line]));
    reads.current = loads;
    return () => {
      alive = false;
      unsubscribe();
      loads.stop();
    };
  }, [path, subscribe]);

  useEffect(() => {
    from.current = since;
    setLines((old) => new Map([...old].filter(([seq]) => seq > since)));
  }, [since]);

  // A restored database bowls the same seqs again, and an old line would name the wrong players.
  useEffect(() => {
    if (lastSeq < seen.current) setLines(new Map());
    seen.current = lastSeq;
  }, [lastSeq]);

  // Once live, and after every reconnection. Fans reconnect together, so later reads spread out.
  useEffect(() => {
    if (!joined) return;
    reads.current[joinedBefore.current ? 'soon' : 'now']();
    joinedBefore.current = true;
  }, [joined]);

  return lines;
}
