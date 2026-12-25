import { useLayoutEffect, useRef } from 'react';
import { Sparkles, ArrowUp, ArrowRight, ChevronRight } from 'lucide-react';
import { Panel, TryAgain } from './ui';

const SUGGESTED = [
  'Who is the highest run scorer?',
  'Who has taken the most wickets?',
  'How many sixes have been hit?',
  'What is the current partnership?',
];

function Conversation({ pairs, full }) {
  const box = useRef(null);
  const latest = pairs.at(-1);
  // Scrolls only the box, so a fan reading elsewhere on the page is not moved.
  useLayoutEffect(() => {
    const newest = box.current.querySelector('.response:last-child');
    if (newest) box.current.scrollTop = newest.offsetTop;
  }, [latest?.id, latest?.answer]);
  const scrolls = full && pairs.length > 0;
  return (
    <div
      ref={box}
      className={full ? 'conversation' : undefined}
      role={scrolls ? 'region' : undefined}
      aria-label={scrolls ? 'Conversation' : undefined}
      tabIndex={scrolls ? 0 : undefined}
    >
      {/* Always on the page, so that a screen reader hears what appears in it. */}
      <div role="status" aria-atomic="false">
        {(full ? pairs : pairs.slice(-1)).map((pair) => (
          <div className="response" key={pair.id}>
            <b>{pair.question}</b>
            {pair.answer || 'Checking the scorecard…'}
          </div>
        ))}
      </div>
    </div>
  );
}

// The server works out every answer from the stored deliveries. Nothing is answered here.
function Questions({ chat, full, open, heading }) {
  const { pairs, problem, text, waiting } = chat;
  return (
    <>
      {full && !pairs.length && (
        <p className="muted">
          Ask about the score, the batters or the bowlers. Answers come from the balls bowled so
          far.
        </p>
      )}
      <Conversation pairs={pairs} full={full} />
      {problem && (
        <>
          <p role="alert">
            <b>{problem.question}</b> {problem.message}
          </p>
          <TryAgain retry={() => chat.ask(problem.question)} heading={heading} />
        </>
      )}
      {!full && pairs.length > 0 && (
        <button className="link more" onClick={open}>
          Open conversation <ArrowRight />
        </button>
      )}
      <form
        className="entry"
        onSubmit={(e) => {
          e.preventDefault();
          chat.ask(text);
        }}
      >
        <input
          aria-label="Ask the match"
          maxLength="300"
          placeholder="Ask about this match…"
          value={text}
          onChange={(e) => chat.edit(e.target.value)}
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
          onClick={() => chat.ask(question)}
        >
          {question}
          <ChevronRight />
        </button>
      ))}
    </>
  );
}

export function Ask({ status, chat, full, open }) {
  const heading = useRef(null);
  return (
    <Panel className="pad ask" id="ask" title="Ask the match" icon={Sparkles} headingRef={heading}>
      {status === 'Preview' ? (
        <p>Ask the match needs the live match. It is off in this simulated preview.</p>
      ) : (
        <Questions chat={chat} full={full} open={open} heading={heading} />
      )}
    </Panel>
  );
}
