import { useContext, useRef } from 'react';
import { Target, LockKeyhole, Check } from 'lucide-react';
import { BUCKETS } from '../../api/src/predictions.js';
import { RocketBall } from './Art';
import { bucketLabel, resultLabel } from './useFan';
import { Panel, Skeleton, TryAgain } from './ui';
import { SavedScore } from './useMatch';

// Why nothing can be locked while the score is not live.
const offline = {
  Preview: 'Predictions are off in this simulated preview',
  Connecting: 'Connecting. You can lock once the score is live',
  Reconnecting: 'Reconnecting. You can lock once the score is live',
};

function lockStatus({ status, open, running, locked, sending }) {
  if (locked) return 'Locked: ' + bucketLabel(locked.bucket) + ' runs for over ' + locked.over;
  if (sending) return 'Sending your prediction…';
  if (offline[status]) return offline[status];
  if (!open) return 'Predictions reopen when the next match starts';
  const left =
    running &&
    ` · ${running.ballsLeft} ${running.ballsLeft === 1 ? 'ball' : 'balls'} left in over ${running.over}`;
  return 'Locks when over ' + open.over + ' starts' + (left || '');
}

function eyebrow({ status, open }) {
  if (status === 'Preview') return 'PREVIEW';
  if (!open) return 'PICKS CLOSED';
  return (open.innings === 2 ? '2ND' : '1ST') + ' INNINGS · OVER ' + open.over;
}

// Buttons stay in place and use aria-disabled, so keyboard focus is never lost.
function LockButton({ play, signIn }) {
  const { status, signedIn, open, locked, sending, selected } = play;
  const disabled =
    status !== 'Live' || (signedIn && (!open || !!locked || sending || selected == null));
  function press() {
    if (disabled) return;
    if (signedIn) play.lock();
    else signIn();
  }
  return (
    <button className="primary" aria-disabled={disabled} onClick={press}>
      {locked ? <Check /> : <LockKeyhole />}
      {locked
        ? 'Prediction locked'
        : !signedIn
          ? 'Sign in to predict'
          : sending
            ? 'Locking…'
            : 'Lock prediction'}
    </button>
  );
}

function History({ play }) {
  const { signedIn, status, list, listFailed, game } = play;
  const heading = useRef(null);
  const saved = useContext(SavedScore);
  return (
    <div className="history">
      <h3 ref={heading} tabIndex={-1}>
        My predictions
      </h3>
      {!signedIn ? (
        <p>Sign in to see your predictions.</p>
      ) : status === 'Preview' || saved ? (
        <p>Your predictions appear when the live feed is back.</p>
      ) : !list && listFailed ? (
        <>
          <p role="alert">Could not load your predictions.</p>
          <TryAgain retry={play.reloadPredictions} heading={heading} />
        </>
      ) : !list ? (
        <>
          <p className="sr-only" role="status">
            Loading your predictions…
          </p>
          <Skeleton shape="rows" />
        </>
      ) : !list.length ? (
        <p>No predictions yet. Lock a range and it shows here, with its points after the over.</p>
      ) : (
        list.map((p) => (
          <div className="row fall" key={p.game + '-' + p.innings + '-' + p.over}>
            <div>
              Inn {p.innings} · Over {p.over} · <b>{bucketLabel(p.bucket)}</b>
              {p.game !== game && <small>Earlier: match {p.game}</small>}
            </div>
            <span>{resultLabel(p)}</span>
          </div>
        ))
      )}
    </div>
  );
}

export function Predict({ play, details, signIn }) {
  const { open, locked, sending, selected, problem } = play;
  const fixed = !open || !!locked || sending;
  return (
    <Panel className="prediction pad" title="Predict the over" icon={Target}>
      <RocketBall />
      <p className="eyebrow">{eyebrow(play)}</p>
      <h3>How many runs will they score?</h3>
      <div className="choices">
        {BUCKETS.map((bucket) => (
          <button
            key={bucket}
            aria-disabled={fixed}
            aria-pressed={selected === bucket}
            onClick={() => !fixed && play.choose(bucket)}
          >
            {bucketLabel(bucket)}
          </button>
        ))}
      </div>
      <LockButton play={play} signIn={signIn} />
      <p className="lockStatus">{lockStatus(play)}</p>
      {problem && <p role="alert">{problem.text}</p>}
      <small>10 pts exact, 3 pts adjacent</small>
      {details && <History play={play} />}
    </Panel>
  );
}
