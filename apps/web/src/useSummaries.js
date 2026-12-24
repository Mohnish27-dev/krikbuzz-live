import { useState, useEffect, useRef } from 'react';
import { request } from './useMatch.js';
import { loader } from './useFan.js';

const KEPT = 4;

// Newest first, each innings once. A push can overtake the history that already holds it.
function merge(old, next) {
  const rows = new Map([...old, ...next].map((s) => [s.game + '-' + s.innings, s]));
  return [...rows.values()].sort((a, b) => b.seq - a.seq).slice(0, KEPT);
}

// The AI summaries of the latest finished innings of one match.
export function useSummaries({ id, joined, subscribe }) {
  const [summaries, setSummaries] = useState([]);
  const [failed, setFailed] = useState(false);
  const reads = useRef(null);
  const joinedBefore = useRef(false);
  // What was pushed since the request now in flight began; null between requests.
  const since = useRef(null);
  const path = 'matches/' + encodeURIComponent(id) + '/summaries';

  useEffect(() => {
    let alive = true;
    const loads = loader(async () => {
      since.current = [];
      try {
        const data = await request(path);
        if (!alive) return;
        // Replaces what is shown, so a restored database does not keep innings it lost.
        setSummaries(merge(data.summaries, since.current));
        setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
      since.current = null;
    });
    const unsubscribe = subscribe('summary', ({ summary }) => {
      since.current?.push(summary);
      setSummaries((old) => merge(old, [summary]));
    });
    reads.current = loads;
    return () => {
      alive = false;
      unsubscribe();
      loads.stop();
    };
  }, [path, subscribe]);

  // Once live, and after every reconnection. Fans reconnect together, so later reads spread out.
  useEffect(() => {
    if (!joined) return;
    reads.current[joinedBefore.current ? 'soon' : 'now']();
    joinedBefore.current = true;
  }, [joined]);

  return { summaries, failed, reload: () => reads.current.now() };
}
