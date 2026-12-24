import { useState, useEffect, useRef } from 'react';
import { request } from './useMatch.js';
import { loader } from './useFan.js';

const KEPT = 50;
// Moderation can take 8 s, which is more than the usual request waits.
const SEND_MS = 12_000;

// Oldest first, each message once. History and pushes overlap and arrive in either order.
function merge(old, next) {
  const rows = new Map([...old, ...next].map((m) => [m.id, m]));
  return [...rows.values()].sort((a, b) => a.id - b.id).slice(-KEPT);
}

// Kept per account, so the next one never sees what happened to the last one's message.
const idle = (token) => ({ token, sending: false, problem: '' });

// The chat of one match: its latest messages and the fan's own sending.
export function useChat({ id, joined, token, expire, subscribe }) {
  const [messages, setMessages] = useState([]);
  const [history, setHistory] = useState({ loaded: false, failed: false });
  const [stored, setStored] = useState(() => idle(token));
  const reads = useRef(null);
  const session = useRef(null);
  const lastJoin = useRef(joined);
  // What was pushed or sent since the history request now in flight began; null between them.
  const since = useRef(null);
  const own = stored.token === token ? stored : idle(token);
  const path = 'matches/' + encodeURIComponent(id) + '/chat';

  function add(message) {
    since.current?.push(message);
    setMessages((old) => merge(old, [message]));
  }

  useEffect(() => {
    let alive = true;
    const loads = loader(async () => {
      since.current = [];
      try {
        const data = await request(path);
        if (!alive) return;
        // Replaces what is shown: after a database restore the ids start lower again, and
        // the old, higher ones would push every new message out of the last 50.
        setMessages(merge(data.messages, since.current));
        setHistory({ loaded: true, failed: false });
      } catch {
        if (alive) setHistory((old) => ({ ...old, failed: true }));
      }
      since.current = null;
    });
    const unsubscribe = subscribe('chat', ({ message }) => add(message));
    reads.current = loads;
    loads.now();
    return () => {
      alive = false;
      unsubscribe();
      loads.stop();
    };
  }, [path, subscribe]);

  // Messages pushed while there was no connection are lost, so every new one reads again.
  useEffect(() => {
    if (joined === lastJoin.current) return;
    lastJoin.current = joined;
    reads.current.soon();
  }, [joined]);

  useEffect(() => {
    let alive = true;
    session.current = () => alive;
    return () => {
      alive = false;
    };
  }, [token]);

  // True once the server has taken the message.
  async function send(text) {
    if (own.sending) return false;
    const alive = session.current;
    setStored({ token, sending: true, problem: '' });
    try {
      const { message } = await request(path, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(SEND_MS),
      });
      // An answer for an account that has since signed out is dropped.
      if (!alive()) return false;
      add(message);
      setStored(idle(token));
      return true;
    } catch (error) {
      if (!alive()) return false;
      if (error.status === 401) expire();
      else {
        const problem = error.status ? error.message : 'Could not reach the server. Try again.';
        setStored({ token, sending: false, problem });
      }
      return false;
    }
  }

  return {
    messages,
    loaded: history.loaded,
    failed: history.failed,
    reload: () => reads.current.now(),
    sending: own.sending,
    problem: own.problem,
    send,
  };
}
