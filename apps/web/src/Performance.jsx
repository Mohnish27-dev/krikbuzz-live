import { useContext, useRef } from 'react';
import { ChartColumn } from 'lucide-react';
import { Panel, Skeleton, TryAgain } from './ui';
import { SavedScore } from './useMatch';

// The fan's own figures for this game. A void over counts for nothing. The points are added up
// here, because the board arrives at another moment and could disagree with the hits.
function figures(predictions, me) {
  const scored = predictions.filter((p) => p.status === 'scored');
  return [
    ['Rank', me ? '#' + me.rank : '–'],
    ['Points', scored.reduce((sum, p) => sum + p.points, 0)],
    ['Overs scored', scored.length],
    ['Exact hits', scored.filter((p) => p.points === 10).length],
    ['Near hits', scored.filter((p) => p.points === 3).length],
    ['Still waiting', predictions.filter((p) => p.status === 'pending').length],
  ];
}

function Mine({ play, signIn, predict, heading }) {
  const { signedIn, status, list, listFailed, game, board, me } = play;
  const saved = useContext(SavedScore);
  if (!signedIn)
    return (
      <>
        <p>Your rank, points and hits show here once you are signed in.</p>
        <button className="primary" onClick={signIn}>
          Sign in to see your performance
        </button>
      </>
    );
  // Zeros would be read as facts, so nothing is counted until the list is really here.
  if (status === 'Preview' || saved)
    return <p>Your performance appears when the live feed is back.</p>;
  if (listFailed)
    return (
      <>
        <p role="alert">Could not load your predictions, so there is no performance to show.</p>
        <TryAgain retry={play.reloadPredictions} heading={heading} />
      </>
    );
  if (!list)
    return (
      <>
        <p className="sr-only" role="status">
          Loading your performance…
        </p>
        <Skeleton shape="stats" rows={6} />
      </>
    );
  const current = list.filter((p) => p.game === game);
  if (!current.length)
    return (
      <>
        <p>No predictions in match {game} yet. Pick a range for the next over to get started.</p>
        <button className="primary" onClick={predict}>
          Make a prediction
        </button>
      </>
    );
  return (
    <>
      <p className="muted">Match {game}</p>
      <dl className="stats">
        {figures(current, board?.game === game ? me : null).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function Performance(props) {
  const heading = useRef(null);
  return (
    <Panel
      className="pad performance"
      title="Your performance"
      icon={ChartColumn}
      headingRef={heading}
    >
      <Mine {...props} heading={heading} />
    </Panel>
  );
}
