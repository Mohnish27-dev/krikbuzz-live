import { useState, useEffect } from 'react';
import { advance, preview, previewBall } from './cricket.js';

export async function request(path, options = {}) {
  const response = await fetch('/api/' + path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
    ...options,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'Service unavailable');
  return data;
}

export function useMatch(id) {
  const [state, setState] = useState(null);
  const [status, setStatus] = useState('Connecting');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true,
      socket,
      timer,
      simulation,
      deadline;
    let current = null,
      failures = 0,
      refresh = false;
    const path = 'matches/' + encodeURIComponent(id);
    function publish(next) {
      current = next;
      setState(next);
    }
    function reconnect() {
      if (!active) return;
      clearTimeout(deadline);
      setStatus(current ? 'Reconnecting' : 'Preview');
      if (!current && !simulation) {
        setState(preview());
        simulation = setInterval(() => setState((previous) => previewBall(previous)), 5000);
      }
      timer = setTimeout(connect, Math.min(30000, 2000 * 2 ** failures++) + Math.random() * 800);
    }
    async function connect() {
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
          publish({
            match,
            gameBalls: balls.filter(
              (b) => b.gameNumber === match.currentGame && b.seq <= match.lastSeq,
            ),
            recentResults: match.lastResult ? [match.lastResult] : [],
          });
          setStatus('Connecting');
        }
        const url = new URL('/ws', location.href);
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        url.search = new URLSearchParams({ matchId: id, since: current.match.lastSeq });
        socket = new WebSocket(url);
        deadline = setTimeout(() => socket.close(), 10000);
        let high;
        socket.onmessage = ({ data }) => {
          if (!active || socket.readyState !== WebSocket.OPEN) return;
          try {
            const event = JSON.parse(data);
            // Snapshot precedes replay. Keep our cursor until the missing balls have arrived.
            if (event.type === 'snapshot') {
              high = event.seq;
              if (high < current.match.lastSeq) throw new Error('Match reset');
            } else if (event.type === 'ball') publish(advance(current, event));
            if (current.match.lastSeq >= high) {
              clearTimeout(deadline);
              failures = 0;
              setStatus('Live');
            }
          } catch {
            refresh = true;
            socket.close();
          }
        };
        socket.onclose = reconnect;
      } catch {
        reconnect();
      }
    }
    connect();
    // A mobile browser may suspend a background connection without a close event.
    let hiddenAt = Date.now();
    const resume = () => {
      if (document.visibilityState === 'hidden') hiddenAt = Date.now();
      else if (Date.now() - hiddenAt > 15000 && socket?.readyState === WebSocket.OPEN) {
        socket.onclose = null;
        socket.close();
        clearTimeout(deadline);
        setStatus('Connecting');
        connect();
      }
    };
    document.addEventListener('visibilitychange', resume);
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(deadline);
      clearInterval(simulation);
      socket?.close();
      document.removeEventListener('visibilitychange', resume);
    };
  }, [id, attempt]);
  return {
    state,
    status,
    retry: () => {
      setStatus('Connecting');
      retry((n) => n + 1);
    },
  };
}
