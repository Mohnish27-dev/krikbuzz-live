import { useLayoutEffect, useRef } from 'react';
import { Trophy } from 'lucide-react';

const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

function Standing({ row, mine }) {
  return (
    <li className={'row standing' + (mine ? ' mine' : '')}>
      <b>#{row.rank}</b>
      <span className="who">{row.name}</span>
      {mine && <b>You</b>}
      <small>{count(row.predictions, 'over')}</small>
      <strong>{count(row.points, 'pt')}</strong>
    </li>
  );
}

function Standings({ rows, userId }) {
  return (
    <ol>
      {rows.map((row) => (
        // Names are not unique, so only the id tells which row is the fan's.
        <Standing key={row.userId} row={row} mine={row.userId === userId} />
      ))}
    </ol>
  );
}

function Current({ board, me, userId }) {
  const listed = board.entries.some((row) => row.userId === userId);
  return (
    <>
      <p className="muted">Match {board.game} · Updates after each completed over.</p>
      {board.entries.length ? (
        <Standings rows={board.entries} userId={userId} />
      ) : (
        <p>No points yet. The first scores appear when an over is completed.</p>
      )}
      {me && !listed && (
        <>
          <p className="muted">Your place</p>
          <Standings rows={[me]} userId={userId} />
        </>
      )}
      {!!board.lastGame?.entries.length && (
        <div className="lastGame">
          <h3>Last match</h3>
          <Standings rows={board.lastGame.entries} userId={userId} />
        </div>
      )}
    </>
  );
}

// The board replaces this button, and focus would fall to the page with it.
function TryAgain({ retry, heading }) {
  const button = useRef(null);
  useLayoutEffect(() => {
    const element = button.current;
    return () => {
      if (document.activeElement === element) heading.current?.focus();
    };
  }, [heading]);
  return (
    <button ref={button} className="link" onClick={retry}>
      Try again
    </button>
  );
}

export function Board({ play, userId }) {
  const { board, me, boardFailed, status } = play;
  const heading = useRef(null);
  return (
    <section className="panel pad leaderboard">
      <h2 ref={heading} tabIndex={-1}>
        <Trophy />
        Leaderboard
      </h2>
      {board ? (
        <Current board={board} me={me} userId={userId} />
      ) : status === 'Preview' ? (
        <p>The leaderboard appears when the live feed is back.</p>
      ) : boardFailed ? (
        <>
          <p role="alert">Could not load the leaderboard.</p>
          <TryAgain retry={play.reloadBoard} heading={heading} />
        </>
      ) : (
        <p role="status">Loading the leaderboard…</p>
      )}
    </section>
  );
}
