import { useState } from 'react';
import { Sparkles, ArrowUp, ChevronRight } from 'lucide-react';
import { request } from './useMatch';

// The server may wait 9 s for the AI, which is more than the usual request waits.
const ASK_MS = 12_000;

const SUGGESTED = [
  'Who is the highest run scorer?',
  'Who has taken the most wickets?',
  'How many sixes have been hit?',
  'What is the current partnership?',
];

// The server works out every answer from the stored deliveries. Nothing is answered here.
function Questions({ id }) {
  const [text, set] = useState('');
  const [reply, show] = useState(null);
  const [problem, warn] = useState(null);
  const waiting = reply !== null && !reply.answer;

  // One question at a time, so a late answer can never replace a newer one.
  async function ask(question) {
    if (waiting || !question.trim()) return;
    show({ question });
    warn(null);
    try {
      const { answer } = await request('matches/' + encodeURIComponent(id) + '/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question }),
        signal: AbortSignal.timeout(ASK_MS),
      });
      show({ question, answer });
      // Cleared only if the box still holds this question, not one typed meanwhile.
      set((now) => (now === question ? '' : now));
    } catch (error) {
      show(null);
      const message = error.status ? error.message : 'Could not reach the server. Try again.';
      // Named, because the box may hold something else by now.
      warn({ question, message });
      // A suggested question goes into the box too, ready to be sent again.
      set((now) => now || question);
    }
  }

  return (
    <>
      {/* Always on the page, so that a screen reader hears what appears in it. */}
      <div role="status">
        {reply && (
          <div className="response">
            <b>{reply.question}</b>
            {reply.answer || 'Checking the scorecard…'}
          </div>
        )}
      </div>
      {problem && (
        <p role="alert">
          <b>{problem.question}</b> {problem.message}
        </p>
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
          maxLength="300"
          placeholder="Ask about this match…"
          value={text}
          onChange={(e) => set(e.target.value)}
        />
        {/* Not `disabled`, so that focus stays on the button while the answer is fetched. */}
        <button aria-label="Ask" aria-disabled={waiting}>
          <ArrowUp />
        </button>
      </form>
      {SUGGESTED.map((question) => (
        <button
          className="prompt row"
          key={question}
          aria-disabled={waiting}
          onClick={() => ask(question)}
        >
          {question}
          <ChevronRight size={15} />
        </button>
      ))}
    </>
  );
}

export function Ask({ status, ...match }) {
  return (
    <section className="panel pad ask" id="ask">
      <h2>
        <Sparkles />
        Ask the match
      </h2>
      {status === 'Preview' ? (
        <p>Ask the match needs the live match. It is off in this simulated preview.</p>
      ) : (
        <Questions {...match} />
      )}
    </section>
  );
}
