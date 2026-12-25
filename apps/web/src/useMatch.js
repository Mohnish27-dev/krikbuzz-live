import { createContext, useState, useEffect, useRef, useCallback } from 'react';
import { advance, preview, sampleBall } from './cricket.js';
import { createSaver, loadMatch } from './savedMatch.js';

// True while the score on screen is the one kept from an earlier visit.
export const SavedScore = createContext(false);

// An error that carries a status is the server's answer; one without never got through.
export async function request(path, options = {}) {
  const response = await fetch('/api/' + path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
    ...options,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    // A form error says which field is wrong in its details, which helps more than the summary.
    const reason = Object.values(data?.details ?? {})[0] || data?.error;
    throw Object.assign(new Error(reason || 'Service unavailable'), {
      status: response.status,
      details: data?.details,
    });
  }
  return data;
}

// Browsers cannot see WebSocket pings, so silence is the only sign of a dead connection.
// Balls arrive every 2.5 s, but a paused simulator is silent too: a live connection that
// goes quiet is replaced without telling the viewer, who is only warned if that fails.
const CONNECT_MS = 10_000;
const LIVE_MS = 15_000;
const REPLACE_MS = 5000;

export function useMatch(id) {
  const [state, setState] = useState(null);
  const [status, setStatus] = useState('Connecting');
  // Counts the connections that went live. What was pushed between two of them is lost.
  const [joined, setJoined] = useState(0);
  const [pushed, setPushed] = useState(null);
  const [missing, setMissing] = useState(false);
  const [saved, setSaved] = useState(false);
  // Set on each return after the viewer was told of a loss: how many balls had passed.
  const [back, setBack] = useState(null);
  const retryNow = useRef(null);
  // These are handed to listeners one by one: state would keep only the last of a batch.
  const listeners = useRef(
    new Map([
      ['chat', new Set()],
      ['commentary', new Set()],
      ['summary', new Set()],
      // Balls that arrive live, as they happen: never one from a catch-up.
      ['delivery', new Set()],
    ]),
  );
  const subscribe = useCallback((type, listener) => {
    listeners.current.get(type).add(listener);
    return () => listeners.current.get(type).delete(listener);
  }, []);
  useEffect(() => {
    let active = true,
      socket,
      retryTimer,
      watchdog,
      simulation;
    let current = null,
      live = false,
      heardAt = 0,
      failures = 0,
      refresh = false,
      lostAt = null,
      showingSaved = false;
    const path = 'matches/' + encodeURIComponent(id);
    const saver = createSaver(id);
    // The score of an earlier visit, shown instead of the preview. It is not put in `current`,
    // so the server's answer replaces it with a fresh load.
    function showSaved() {
      const stored = loadMatch(id);
      if (!stored) return false;
      setState(stored);
      setSaved(true);
      return true;
    }
    function paint() {
      setState(current);
      saver.keep(current);
    }
    // With the match from before the ball too: the ball may have ended the innings.
    function deliver(ball, before, { match: after, recentResults }) {
      const delivery = { ball, before, after, result: recentResults[0] };
      listeners.current.get('delivery').forEach((listener) => listener(delivery));
    }
    function reconnect() {
      if (!active) return;
      // Only before anything is on screen: the preview is never replaced by an old score.
      if (!current && !simulation) showingSaved ||= showSaved();
      setStatus(current || showingSaved ? 'Reconnecting' : 'Preview');
      if (current) {
        lostAt ??= current.match.lastSeq;
        setBack(null);
      }
      if (!current && !showingSaved && !simulation) {
        let sample = preview();
        setState(sample);
        simulation = setInterval(() => {
          const ball = sampleBall(sample.match);
          const before = sample.match;
          sample = advance(sample, ball);
          setState(sample);
          deliver(ball, before, sample);
        }, 5000);
      }
      retryTimer = setTimeout(
        connect,
        Math.min(30000, 2000 * 2 ** failures++) + Math.random() * 800,
      );
    }
    // close() on a dead network can take minutes to report back, so stop listening first.
    function hangUp() {
      clearTimeout(watchdog);
      live = false;
      if (!socket) return;
      socket.onmessage = socket.onclose = null;
      socket.close();
      socket = null;
    }
    function drop() {
      hangUp();
      reconnect();
    }
    // The status stays as it is, unless the new connection fails too.
    function replace() {
      hangUp();
      connect(REPLACE_MS);
    }
    function watch(ms) {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => (live ? replace() : drop()), ms);
    }
    async function connect(patience = CONNECT_MS) {
      clearTimeout(retryTimer);
      retryTimer = null;
      try {
        if (!current || refresh) {
          const { match } = await request(path);
          if (!active) return;
          // The history endpoint spans every game. Request only rows for the current one.
          const { balls } = await request(
            path + '/balls?since=' + (match.lastResult?.finalSeq ?? 0),
          );
          if (!active) return;
          clearInterval(simulation);
          simulation = null;
          refresh = false;
          current = {
            match,
            gameBalls: balls.filter(
              (b) => b.gameNumber === match.currentGame && b.seq <= match.lastSeq,
            ),
            recentResults: match.lastResult ? [match.lastResult] : [],
          };
          showingSaved = false;
          setSaved(false);
          paint();
          setStatus('Connecting');
        }
        const url = new URL('/ws', location.href);
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        url.search = new URLSearchParams({ matchId: id, since: current.match.lastSeq });
        socket = new WebSocket(url);
        heardAt = Date.now();
        watch(patience);
        let high;
        socket.onmessage = ({ data }) => {
          heardAt = Date.now();
          try {
            const event = JSON.parse(data);
            // Chat, commentary and summaries have no place among the balls: they only show that
            // the connection is alive.
            const heard = listeners.current.get(event.type);
            if (heard) {
              heard.forEach((listener) => listener(event));
              return watch(live ? LIVE_MS : patience);
            }
            // Snapshot precedes replay. Keep our cursor until the missing balls have arrived.
            if (event.type === 'snapshot') {
              high = event.seq;
              if (high < current.match.lastSeq) throw new Error('Match reset');
            } else if (event.type === 'ball') {
              // A ball went missing on a live connection: a new one replays it.
              if (live && event.seq > current.match.lastSeq + 1) return replace();
              const before = current.match;
              current = advance(current, event);
              if (live && current.match !== before) deliver(event, before, current);
            } else if (event.type === 'leaderboard') {
              setPushed(event);
            }
            // Paint a catch-up once, so the score does not race through old balls.
            if (current.match.lastSeq >= high) {
              if (!live) {
                setJoined((count) => count + 1);
                if (lostAt != null) setBack({ balls: current.match.lastSeq - lostAt });
                lostAt = null;
              }
              live = true;
              failures = 0;
              paint();
              setStatus('Live');
            }
            watch(live ? LIVE_MS : patience);
          } catch {
            refresh = true;
            drop();
          }
        };
        socket.onclose = drop;
      } catch (error) {
        // A wrong address must not be answered with the sample match. The demo always
        // exists, so a 404 there means the API is not being served, which is the preview.
        if (error.status === 404 && !current && id !== 'demo') {
          if (active) setMissing(true);
        } else reconnect();
      }
    }
    function offline() {
      if (socket) drop();
    }
    // The network or the viewer is back: do not sit out the backoff, and do not trust a
    // socket that was silent while a phone had the page suspended.
    function wake() {
      failures = 0;
      if (retryTimer) connect();
      else if (socket?.readyState === WebSocket.OPEN && Date.now() - heardAt > LIVE_MS) replace();
    }
    function show() {
      if (document.visibilityState === 'visible') wake();
      else saver.flush();
    }
    // The Retry button keeps the score on screen, and joins an attempt already in flight.
    retryNow.current = () => {
      // A click can land just after the connection came back.
      if (!live) setStatus('Connecting');
      wake();
    };
    connect();
    window.addEventListener('offline', offline);
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', show);
    window.addEventListener('pagehide', saver.flush);
    return () => {
      saver.flush();
      window.removeEventListener('pagehide', saver.flush);
      active = false;
      clearTimeout(retryTimer);
      hangUp();
      clearInterval(simulation);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', show);
    };
  }, [id]);
  return {
    state,
    status,
    joined,
    pushed,
    missing,
    saved,
    back,
    subscribe,
    retry: () => retryNow.current(),
  };
}
