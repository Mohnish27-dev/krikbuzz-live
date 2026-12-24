import { useLayoutEffect, useRef } from 'react';

// The next innings starts at once, so each one says which match and innings it is about.
function Innings({ summary: s }) {
  return (
    <article>
      <h3>
        Match {s.game} · {s.innings === 1 ? '1st' : '2nd'} innings summary{' '}
        <span className="ai" role="img" aria-label="AI summary">
          AI
        </span>
      </h3>
      <p>
        <b>{s.team}</b> {s.runs}/{s.wickets} ({s.overs} ov)
      </p>
      <ul>
        {s.highlights.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </article>
  );
}

export function LatestSummary({ summaries }) {
  if (!summaries.length) return null;
  return (
    <section className="panel pad summary" aria-label="Latest innings summary">
      <Innings summary={summaries[0]} />
    </section>
  );
}

// A successful retry takes this button away, and focus would fall to the page with it.
function TryAgain({ retry, heading }) {
  const button = useRef(null);
  useLayoutEffect(() => {
    const element = button.current;
    return () => {
      // No scrolling: the fan stays where the summaries have just appeared.
      if (document.activeElement === element) heading.current?.focus({ preventScroll: true });
    };
  }, [heading]);
  return (
    <button ref={button} className="link" onClick={retry}>
      Try again
    </button>
  );
}

export function Summaries({ summaries, failed, reload, heading }) {
  if (!summaries.length && !failed) return null;
  return (
    <section className="panel pad summary" aria-label="Innings summaries">
      {failed && (
        <>
          <p role="alert">Could not load the innings summaries.</p>
          <TryAgain retry={reload} heading={heading} />
        </>
      )}
      {summaries.map((s) => (
        <Innings key={s.game + '-' + s.innings} summary={s} />
      ))}
    </section>
  );
}
