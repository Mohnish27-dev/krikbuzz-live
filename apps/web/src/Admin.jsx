import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  StepForward,
} from 'lucide-react';
import { request } from './useMatch';
import { Panel, Skeleton, TryAgain } from './ui';
import { groupedOvers, short } from './cricket';

const STATES = { running: 'Running', paused: 'Paused', standby: 'Standby' };
const PROVIDER_STATES = {
  ok: 'Ready',
  'cooling-down': 'Cooling down',
  'over-limit': 'Daily limit reached',
};
const FAILURES = {
  403: 'This account is not allowed to run the simulator. Sign out and in again.',
  409: 'Another server is running this match, so this one cannot change its simulator.',
  503: 'The simulator is not available on this server right now.',
};

function outcome({ wicket, kind, totalRuns }) {
  if (wicket) return 'wicket';
  const runs = totalRuns === 0 ? 'no run' : totalRuns + (totalRuns === 1 ? ' run' : ' runs');
  return kind === 'legal' ? runs : (kind === 'wide' ? 'wide, ' : 'no ball, ') + runs;
}

// What the bowled ball did, numbered as the ball by ball list numbers it.
function bowled({ ball, match }) {
  const name = 'Match ' + ball.gameNumber;
  // The next innings starts with no legal ball, so this one's number cannot be read from it.
  if (match.currentInnings !== ball.innings)
    return name + ', last ball of the innings: ' + outcome(ball) + '.';
  const legal = match.legalBalls - (ball.overNumber - 1) * 6 + (ball.kind === 'legal' ? 0 : 1);
  return name + ', bowled ' + (ball.overNumber - 1) + '.' + legal + ': ' + outcome(ball) + '.';
}

const DONE = {
  status: () => 'Simulator state refreshed.',
  pause: () => 'Simulator paused.',
  resume: () => 'Simulator resumed.',
  restart: () => 'The simulator is running with a fresh ball timer.',
  step: (result) => bowled(result.tick),
};

// One command at a time. Every answer carries the simulator's state.
function useSimulator({ id, token, expire }) {
  const [simulator, setSimulator] = useState(null);
  const [busy, setBusy] = useState(false);
  const [news, setNews] = useState('');
  const [problem, setProblem] = useState('');
  const running = useRef(false);
  const alive = useRef(true);
  const send = (action) =>
    request('matches/' + encodeURIComponent(id) + '/simulate', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });

  async function run(action, quiet) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setNews('');
    setProblem('');
    try {
      const result = await send(action);
      if (!alive.current) return;
      setSimulator(result);
      if (!quiet) setNews(DONE[action](result));
    } catch (error) {
      // An answer that arrives after leaving must not sign out whoever is signed in now.
      if (!alive.current) return;
      if (error.status === 401) return expire();
      setProblem(
        error.status
          ? (FAILURES[error.status] ?? 'The command failed. Try again.')
          : 'Could not reach the server. Try again.',
      );
      // What the command left behind is unknown, so ask. Without an answer, show no state.
      const now = action === 'status' ? null : await send('status').catch(() => null);
      if (alive.current) setSimulator(now);
    }
    running.current = false;
    setBusy(false);
  }

  useEffect(() => {
    alive.current = true;
    run('status', true);
    return () => {
      alive.current = false;
    };
  }, []);

  return { simulator, busy, news, problem, run };
}

function lastBall(balls) {
  const ball = groupedOvers(balls).at(-1)?.balls.at(-1);
  if (!ball) return 'No ball yet in this match';
  return ball.label + ' · ' + outcome(ball) + ' · ' + ball.bowlerName + ' to ' + ball.batterName;
}

// Buttons stay in place and use aria-disabled, so keyboard focus is never lost.
function Command({ icon: Icon, busy, run, children }) {
  return (
    <button className="secondary" aria-disabled={busy} onClick={run}>
      <Icon />
      {children}
    </button>
  );
}

function Simulator({ id, state, token, expire }) {
  const { simulator, busy, news, problem, run } = useSimulator({ id, token, expire });
  const { match, gameBalls } = state;
  const paused = simulator?.state === 'paused';
  const facts = [
    ['State', simulator ? STATES[simulator.state] : busy ? 'Checking…' : 'Unknown'],
    ['Interval', simulator ? simulator.intervalMs / 1000 + ' s between balls' : '–'],
    [
      'Match',
      `${id} · Match ${match.currentGame}, ${short(match.teamBatting)} ` +
        `${match.runs}/${match.wickets}`,
    ],
    ['Last ball', lastBall(gameBalls)],
  ];
  return (
    <Panel className="pad simulator" title="Simulator" icon={SlidersHorizontal}>
      <dl className="facts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className={label === 'State' ? simulator?.state : undefined}>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="commands">
        <Command
          icon={paused ? Play : Pause}
          busy={busy}
          run={() => run(paused ? 'resume' : 'pause')}
        >
          {paused ? 'Resume' : 'Pause'}
        </Command>
        <Command icon={StepForward} busy={busy} run={() => run('step')}>
          Bowl one ball
        </Command>
        <Command icon={RotateCcw} busy={busy} run={() => run('restart')}>
          Restart timer
        </Command>
        <Command icon={RefreshCw} busy={busy} run={() => run('status')}>
          Refresh
        </Command>
      </div>
      <p role="status">{news}</p>
      {problem && <p role="alert">{problem}</p>}
    </Panel>
  );
}

function useUsage({ token, expire }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  const reading = useRef(false);
  async function load() {
    if (reading.current) return;
    reading.current = true;
    try {
      const next = await request('ai/usage', { headers: { Authorization: 'Bearer ' + token } });
      if (!alive.current) return;
      setData(next);
      setFailed(false);
    } catch (error) {
      if (!alive.current) return;
      if (error.status === 401) return expire();
      setFailed(true);
    }
    reading.current = false;
  }
  useEffect(() => {
    alive.current = true;
    load();
    return () => {
      alive.current = false;
    };
  }, []);
  return { data, failed, load };
}

function Providers({ providers }) {
  if (!providers.length) return <p>No AI provider is set up on this server.</p>;
  return (
    <ul className="providers">
      {providers.map((p) => (
        <li key={p.name}>
          <b>{p.name}</b>
          <span className={'state ' + p.state}>{PROVIDER_STATES[p.state] ?? p.state}</span>
          <small>
            {p.model} · {p.usedToday}
            {p.dailyLimit ? ' of ' + p.dailyLimit : ''} requests today
          </small>
        </li>
      ))}
    </ul>
  );
}

function UsageTable({ usage }) {
  if (!usage.length) return <p>No AI requests in the last seven days.</p>;
  const columns = ['Day', 'Feature', 'Provider', 'Calls', 'Failed', 'Tokens', 'Cost'];
  return (
    // Focusable, so that a keyboard can scroll it on a narrow screen.
    <div className="usage" role="region" aria-label="AI usage by feature" tabIndex={0}>
      <table>
        <caption className="sr-only">AI requests by day, feature and provider</caption>
        <thead>
          <tr>
            {columns.map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {usage.map((row) => (
            <tr key={[row.day, row.provider, row.model, row.feature].join(' ')}>
              <th scope="row">{row.day}</th>
              <td>{row.feature}</td>
              <td>{row.provider}</td>
              <td>{row.requests}</td>
              <td>{row.failures}</td>
              <td>{(row.inputTokens + row.outputTokens).toLocaleString('en-GB')}</td>
              <td>{row.costUsd == null ? '–' : '$' + row.costUsd.toFixed(4)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Usage(props) {
  const { data, failed, load } = useUsage(props);
  const heading = useRef(null);
  return (
    <Panel
      className="pad aiUsage"
      title="AI usage"
      icon={Bot}
      headingRef={heading}
      action={
        <button className="link" onClick={load}>
          Refresh usage
        </button>
      }
    >
      {failed && (
        <>
          <p role="alert">Could not load the AI usage.</p>
          <TryAgain retry={load} heading={heading} />
        </>
      )}
      {data ? (
        <>
          <Providers providers={data.providers} />
          <h3>Last seven days</h3>
          <UsageTable usage={data.usage} />
        </>
      ) : (
        !failed && (
          <>
            <p className="sr-only" role="status">
              Loading the AI usage…
            </p>
            <Skeleton shape="rows" rows={4} />
          </>
        )
      )}
    </Panel>
  );
}

function Notice({ children }) {
  return (
    <Panel className="pad" title="Admin" icon={SlidersHorizontal}>
      {children}
    </Panel>
  );
}

export function Admin({ id, state, status, account, expire, signIn }) {
  if (account?.role !== 'admin')
    return (
      <Notice>
        <p>This screen is for admins.</p>
        {!account && (
          <button className="primary signIn" onClick={signIn}>
            Sign in as an admin
          </button>
        )}
      </Notice>
    );
  if (status === 'Preview')
    return (
      <Notice>
        <p>The admin tools need the live match. They are off in this simulated preview.</p>
      </Notice>
    );
  return (
    <div className="adminGrid">
      <Simulator id={id} state={state} token={account.token} expire={expire} />
      <Usage token={account.token} expire={expire} />
    </div>
  );
}
