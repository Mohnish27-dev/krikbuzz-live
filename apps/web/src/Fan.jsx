import { useState, useEffect } from 'react';
import { Sparkles, ArrowUp, Send, MessagesSquare, ChevronRight } from 'lucide-react';
import { rate, short, resultText } from './cricket';

function useLocal(key) {
  function read(fallback = []) {
    try {
      return JSON.parse(localStorage.getItem(key) || '[]');
    } catch {
      return fallback;
    }
  }
  const [items, set] = useState(read);
  useEffect(() => {
    function sync(e) {
      if (e.key === key) set(read());
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [key]);
  return [
    items,
    (update) => {
      const next = update(read(items));
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* Private browsing can limit storage. Keep the in-memory copy. */
      }
      set(next);
    },
  ];
}

function answer(text, c, balls) {
  const q = text.toLowerCase();
  const leader = (rows, metric, unit) => {
    const max = Math.max(...rows.map((p) => p[metric]));
    return max > 0
      ? rows
          .filter((p) => p[metric] === max)
          .map((p) => p.name)
          .join(' and ') +
          ' · ' +
          max +
          ' ' +
          unit +
          ' this innings.'
      : 'None yet this innings.';
  };
  if (/last (match|game)/.test(q))
    return c.lastResult ? resultText(c.lastResult) : 'No previous result available.';
  if (/last (ball|delivery)/.test(q)) {
    const b = balls.at(-1);
    return b
      ? b.bowlerName +
          ' to ' +
          b.batterName +
          ' · ' +
          (b.wicket ? 'Wicket' : b.totalRuns + ' runs (' + b.kind + ')')
      : 'No deliveries yet.';
  }
  if (/(highest|top|most runs|leading run)/.test(q)) return leader(c.batters, 'runs', 'runs');
  if (/most wickets|best bowler/.test(q)) return leader(c.bowlers, 'wickets', 'wickets');
  if (/partnership/.test(q))
    return c.partnership.runs + ' runs off ' + c.partnership.balls + ' balls.';
  if (/boundar|how many (sixes|fours)/.test(q))
    return c.boundaries.fours + ' fours and ' + c.boundaries.sixes + ' sixes this innings.';
  if (/target|need|required|rrr/.test(q))
    return c.target
      ? short(c.battingTeam) +
          ' need ' +
          (c.target - c.runs) +
          ' from ' +
          c.remainingBalls +
          ' balls. Target ' +
          c.target +
          ', required rate ' +
          rate(c.requiredRunRate) +
          '.'
      : 'The target is set after the first innings.';
  if (/on strike|batting now/.test(q))
    return c.striker.name + ' on strike with ' + c.nonStriker.name + ' at the other end.';
  if (/current run rate|crr/.test(q))
    return c.legalBalls ? rate(c.runRate) + ' runs per over.' : 'No legal deliveries yet.';
  if (/^(what is |what's |show )?(the )?(current )?score\??$/.test(q))
    return short(c.battingTeam) + ' ' + c.runs + '/' + c.wickets + ' after ' + c.overs + ' overs.';
  return 'I can answer questions about this innings’ score, top scorer, boundaries, partnership, run rate, target or last ball.';
}

export function Ask({ card, balls }) {
  const [text, set] = useState('');
  const [reply, show] = useState(null);
  function ask(q) {
    if (!q.trim()) return;
    show({ q, answer: answer(q, card, balls), over: card.overs, innings: card.innings });
    set('');
  }
  return (
    <section className="panel pad ask" id="ask">
      <h2>
        <Sparkles />
        Ask the match
      </h2>
      {reply && (
        <div className="response" role="status">
          <small>
            Inn {reply.innings} · {reply.over} ov
          </small>
          <b>{reply.q}</b>
          {reply.answer}
        </div>
      )}
      <form
        className="entry"
        onSubmit={(e) => {
          e.preventDefault();
          ask(text);
        }}
      >
        <input
          aria-label="Ask the match"
          maxLength="140"
          placeholder="Ask about this match…"
          value={text}
          onChange={(e) => set(e.target.value)}
        />
        <button aria-label="Ask">
          <ArrowUp />
        </button>
      </form>
      {['Who’s the top scorer?', 'What’s the current run rate?', 'How many boundaries?'].map(
        (q) => (
          <button className="prompt row" key={q} onClick={() => ask(q)}>
            {q}
            <ChevronRight size={15} />
          </button>
        ),
      )}
    </section>
  );
}

export function Chat({ match, fan }) {
  const [messages, save] = useLocal('krik-chat-' + match.id);
  const [text, set] = useState('');
  const [error, warn] = useState('');
  function send(e) {
    e.preventDefault();
    if (!text.trim()) return;
    const now = Date.now();
    if (messages.filter((m) => m.id === fan.id && now - m.time < 10000).length >= 5)
      return warn('Five messages in ten seconds. Try again shortly.');
    save((rows) => [{ ...fan, time: now, text: text.trim() }, ...rows.slice(0, 49)]);
    warn('');
    set('');
  }
  return (
    <section className="panel pad">
      <h2>
        <MessagesSquare />
        Fan chat
      </h2>
      <p className="muted">
        Local room · Shared across tabs in this browser. The last 50 messages stay on this device.
      </p>
      <form className="entry" onSubmit={send}>
        <input
          value={text}
          onChange={(e) => set(e.target.value)}
          maxLength="240"
          placeholder={'Message as ' + fan.name}
          aria-label="Chat message"
        />
        <button aria-label="Send message">
          <Send />
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      <div aria-live="polite">
        {messages.map((m) => (
          <div key={m.time + m.id} className="message">
            <small>
              {m.name} · {new Date(m.time).toLocaleTimeString()}
            </small>
            {m.text}
          </div>
        ))}
      </div>
    </section>
  );
}
