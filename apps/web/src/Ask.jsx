import { useContext, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { Sparkles, ArrowUp, ArrowRight, ChevronRight, Mic, Volume2 } from 'lucide-react';
import { Panel, TryAgain } from './ui';
import { SavedScore } from './useMatch';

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

// What the microphone is doing or could not do, and the choice to hear the answers.
function Voice({ voice, note, full }) {
  return (
    <div className="voice">
      {/* Always on the page, so that a screen reader hears it start listening. */}
      <p className="listening" aria-live="polite">
        {voice.listening && 'Listening… Press the microphone again to stop.'}
      </p>
      {voice.problem && <p role="alert">{voice.problem}</p>}
      {voice.supported ? (
        <p id={note} className="muted">
          Your browser may send the audio to its own speech service. We never record or store it.
        </p>
      ) : (
        full && (
          <p className="muted">Voice is not supported in this browser. Typing works as before.</p>
        )
      )}
      {voice.canRead && (
        <button type="button" className="link" aria-pressed={voice.reading} onClick={voice.toggle}>
          <Volume2 /> Read answers aloud
        </button>
      )}
    </div>
  );
}

// The server works out every answer from the stored deliveries. Nothing is answered here.
function Questions({ chat, full, open, heading }) {
  const { pairs, problem, text, waiting, voice } = chat;
  const note = useId();
  // No microphone stays open once its button has gone.
  useEffect(() => () => voice.abort(), []);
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
        {voice.supported && (
          <button
            type="button"
            className="mic"
            aria-label="Ask by voice"
            aria-describedby={note}
            aria-pressed={voice.listening}
            aria-disabled={waiting}
            onClick={() => !waiting && voice.listen(text)}
          >
            <Mic />
          </button>
        )}
        {/* Not `disabled`, so that focus stays on the button while the answer is fetched. */}
        <button aria-label="Ask" aria-disabled={waiting}>
          <ArrowUp />
        </button>
      </form>
      <Voice voice={voice} note={note} full={full} />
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
  const saved = useContext(SavedScore);
  return (
    <Panel className="pad ask" id="ask" title="Ask the match" icon={Sparkles} headingRef={heading}>
      {status === 'Preview' ? (
        <p>Ask the match needs the live match. It is off in this simulated preview.</p>
      ) : saved ? (
        <p>Ask the match needs a connection. You are looking at a saved score.</p>
      ) : (
        <Questions chat={chat} full={full} open={open} heading={heading} />
      )}
    </Panel>
  );
}
