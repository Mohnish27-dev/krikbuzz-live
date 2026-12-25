import { AiMark, Panel, TryAgain } from './ui';

// The next innings starts at once, so each one says which match and innings it is about.
function Innings({ summary: s }) {
  return (
    <article>
      <h3>
        Match {s.game} · {s.innings === 1 ? '1st' : '2nd'} innings summary{' '}
        <AiMark label="AI summary" />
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
    <Panel className="pad summary" aria-label="Latest innings summary">
      <Innings summary={summaries[0]} />
    </Panel>
  );
}

export function Summaries({ summaries, failed, loaded, reload, heading }) {
  if (!summaries.length && !failed)
    return loaded ? (
      <Panel className="pad noSummary" aria-label="Innings summaries">
        <p className="muted">An AI summary of each innings appears here once it ends.</p>
      </Panel>
    ) : null;
  return (
    <Panel className="pad summary" aria-label="Innings summaries">
      {failed && (
        <>
          <p role="alert">Could not load the innings summaries.</p>
          {/* No scrolling: the fan stays where the summaries have just appeared. */}
          <TryAgain retry={reload} heading={heading} preventScroll />
        </>
      )}
      {summaries.map((s) => (
        <Innings key={s.game + '-' + s.innings} summary={s} />
      ))}
    </Panel>
  );
}
