import { useEffect, useRef } from 'react';
import { Bell } from 'lucide-react';
import { usePush } from './usePush';
import { Panel, Skeleton, TryAgain } from './ui';

const STATES = {
  loading: 'Checking wicket alerts…',
  unsupported: 'This browser does not support notifications.',
  homeScreen:
    'On an iPhone or iPad, first add this site to the Home Screen: tap Share, then Add to Home Screen. Open it from there and turn alerts on.',
  unavailable: 'Wicket alerts are not available on this server.',
  noWorker: 'Wicket alerts could not start in this browser. Reload the page, or try again.',
  blocked:
    'Notifications are blocked for this site. Allow them in your browser’s site settings (the icon beside the address), then try again.',
  off: 'Off. Turn on to hear of wickets when this page is not open.',
  on: 'On for this browser.',
};
const NOTES = {
  saving: 'Saving…',
  saved: 'Saved.',
  dismissed: 'Notifications were not allowed, so alerts are still off.',
};
const BUSY = { on: 'Turning on…', off: 'Turning off…' };
const RETRY = ['noWorker', 'blocked', 'failed'];

function Choice({ name, label, value, change, children }) {
  return (
    <div className="formField">
      <label htmlFor={'alerts-' + name}>{label}</label>
      <select id={'alerts-' + name} value={value} onChange={(e) => change(e.target.value)}>
        {children}
      </select>
    </div>
  );
}

function Preferences({ teams, preferences, change }) {
  return (
    <>
      <Choice
        name="team"
        label="Wickets lost by"
        value={preferences.team ?? ''}
        change={(team) => change({ team: team || null })}
      >
        <option value="">Either team</option>
        {teams.map((team) => (
          <option key={team}>{team}</option>
        ))}
      </Choice>
      <Choice
        name="often"
        label="How often"
        value={preferences.everyMinutes}
        change={(minutes) => change({ everyMinutes: Number(minutes) })}
      >
        <option value="0">Every wicket</option>
        <option value="5">One per 5 minutes</option>
        <option value="15">One per 15 minutes</option>
      </Choice>
    </>
  );
}

export function Notifications(props) {
  const push = usePush(props);
  const { view, busy, note, error, preferences } = push;
  const heading = useRef(null);
  // A button that goes away with its state would leave the focus nowhere.
  useEffect(() => {
    if (document.activeElement === document.body) heading.current.focus();
  }, [view]);
  const waiting = !!busy || note === 'saving';
  return (
    <Panel className="pad alerts" title="Wicket alerts" icon={Bell} headingRef={heading}>
      {/* Always here, so that a screen reader hears each change. */}
      <p role="status">{BUSY[busy] ?? NOTES[note] ?? STATES[view]}</p>
      {view === 'loading' && <Skeleton rows={2} />}
      {view === 'on' && <Preferences {...push} preferences={preferences} />}
      {error && <p role="alert">{error}</p>}
      {/* One button for both, not `disabled`, so that focus stays on it. */}
      {(view === 'on' || view === 'off') && (
        <button
          className={view === 'on' ? 'secondary' : 'primary'}
          aria-disabled={waiting}
          onClick={push.toggle}
        >
          {view === 'on' ? 'Turn off' : 'Turn on'}
        </button>
      )}
      {RETRY.includes(view) && <TryAgain retry={push.reload} heading={heading} />}
    </Panel>
  );
}
