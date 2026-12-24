import { Fragment, useState } from 'react';
import {
  ArrowRight,
  Activity,
  Handshake,
  Share2,
  Signal,
  Radio,
  RefreshCw,
  Table2,
} from 'lucide-react';
import { Crest, Jersey } from './Art';
import { short, rate, resultText, token, groupedOvers } from './cricket';

// True when the value changed on the connection already on screen. A catch-up after a
// reconnect or a silent replacement must not look like something that just happened.
function useFresh(value, joined, status) {
  const [last, setLast] = useState({ value, joined, fresh: false });
  if (last.value !== value || last.joined !== joined) {
    const fresh = last.joined === joined && status !== 'Connecting';
    setLast({ value, joined, fresh });
  }
  return last.fresh;
}

function Team({ name, score, batting, fresh }) {
  return (
    <div className="team">
      <Crest team={name} />
      <div>
        <h2>
          <span className="long">{name}</span>
          <span className="compact">{short(name)}</span>
          {batting && <Bat />}
        </h2>
        {score ? (
          <div className="score">
            <strong key={score.runs + '-' + score.wickets} className={fresh ? 'pop' : undefined}>
              {score.runs}/{score.wickets}
            </strong>{' '}
            <span>({score.overs} ov)</span>
          </div>
        ) : (
          <div className="waiting">Yet to bat</div>
        )}
      </div>
    </div>
  );
}
function Bat() {
  return (
    <svg
      width="19"
      height="19"
      viewBox="0 0 20 20"
      fill="currentColor"
      aria-label="On strike"
      role="img"
    >
      <path transform="rotate(43 10 10)" d="M9 0h2v6l2 1v11q-3 1-6 0V7l2-1Z" />
      <circle cx="15" cy="15" r="2.4" />
    </svg>
  );
}
function Ball({ value }) {
  const color = { 4: 'four', 6: 'six', W: 'out' }[value] || (value.length > 1 ? 'extra' : '');
  return <span className={'ball ' + color}>{value}</span>;
}
export function Hero({ card: c, match, status, joined, retry }) {
  const fresh = useFresh(c.runs + '-' + c.wickets, joined, status);
  const [notice, setNotice] = useState('');
  const [initialSeq] = useState(c.lastSeq);
  const highlight = c.lastSeq > initialSeq && { 4: 'FOUR', 6: 'SIX', W: 'OUT' }[c.recentSix.at(-1)];
  async function share() {
    try {
      if (navigator.share) await navigator.share({ title: 'Krikbuzz Live', url: location.href });
      else {
        await navigator.clipboard.writeText(location.href);
        setNotice('Link copied');
      }
    } catch (error) {
      if (error.name !== 'AbortError') setNotice('Unable to share');
    }
    setTimeout(() => setNotice(''), 2500);
  }
  const chasing = c.target != null;
  const total = match.oversPerInnings;
  return (
    <section className="hero" aria-label="Match score">
      <div className="sky">
        <div className="meta row">
          <div className="group">
            <span className={'badge ' + status}>
              <i />
              {status}
            </span>
            <span>Match {c.currentGame}</span>
            <b>·</b>
            {total} overs<b>·</b>
            <span>{chasing ? '2nd' : '1st'} innings</span>
          </div>
          <div className="group">
            <span className="updated">
              <Signal size={16} />
              <span>Updated</span> {new Date(match.updatedAt).toLocaleTimeString('en-GB')}
            </span>
            <button className="icon" onClick={share} aria-label="Share match">
              <Share2 size={17} />
            </button>
          </div>
          {notice && (
            <span role="status" className="notice">
              {notice}
            </span>
          )}
        </div>
        <div className="teams" aria-live="polite">
          <Team name={c.battingTeam} score={c} batting fresh={fresh} />
          <span className="vs">
            VS
            {highlight && (
              <span key={c.lastSeq} className={'highlight ' + highlight}>
                {highlight}
              </span>
            )}
          </span>
          <Team name={c.bowlingTeam} score={c.previousInnings} />
        </div>
        <p className="equation">
          {chasing ? (
            <>
              {short(c.battingTeam)} need{' '}
              <b>
                {c.target - c.runs} {c.target - c.runs === 1 ? 'run' : 'runs'}
              </b>{' '}
              from{' '}
              <b>
                {c.remainingBalls} {c.remainingBalls === 1 ? 'ball' : 'balls'}
              </b>
            </>
          ) : (
            <>
              {short(c.battingTeam)} batting first <span>·</span>{' '}
              <b>
                {c.remainingBalls} {c.remainingBalls === 1 ? 'ball' : 'balls'} left
              </b>
            </>
          )}
        </p>
      </div>
      <div className="heroBottom">
        <div className="rates">
          <span title="Current run rate">
            CRR <strong>{rate(c.runRate)}</strong>
          </span>
          {chasing ? (
            <>
              <span title="Required run rate">
                RRR <strong>{rate(c.requiredRunRate)}</strong>
              </span>
              <span>
                Target <strong>{c.target}</strong>
              </span>
            </>
          ) : (
            <>
              <span>
                Fours <strong>{c.boundaries.fours}</strong>
              </span>
              <span>
                Sixes <strong>{c.boundaries.sixes}</strong>
              </span>
            </>
          )}
        </div>
        <div className="recent">
          Last 6{' '}
          <div className="group">
            {c.recentSix.map((value, i) => (
              <Ball key={c.lastSeq - c.recentSix.length + i} value={value} />
            ))}
            {Array.from({ length: 6 - c.recentSix.length }, (_, i) => (
              <span className="emptyBall" key={'empty' + i} />
            ))}
          </div>
        </div>
      </div>
      {c.lastResult && (
        <div className="previous">
          Last match <span>·</span> {resultText(c.lastResult)}
        </div>
      )}
      {status !== 'Live' && status !== 'Connecting' && (
        <div className="retry">
          {status === 'Preview'
            ? 'Live feed unavailable · Local simulation'
            : 'Connection lost · Retrying'}
          <button onClick={retry}>
            <RefreshCw size={13} /> Retry
          </button>
        </div>
      )}
    </section>
  );
}

function Players({ c, full }) {
  const batters = full
    ? c.batters
    : [c.striker, c.nonStriker].map((p) => c.batters.find((b) => b.id === p.id));
  const bowlers = full
    ? c.bowlers
    : [
        c.bowlers.find((b) => b.id === c.bowler.id) ?? {
          ...c.bowler,
          overs: '0.0',
          runsConceded: 0,
          wickets: 0,
        },
      ];
  return (
    <>
      <table>
        <thead>
          <tr>
            {['Batter', 'R', 'B', '4s', '6s', 'SR'].map((label) => (
              <th key={label}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {batters.map((b) => (
            <tr key={b.id}>
              <th scope="row">
                <div className="player">
                  <Jersey team={c.battingTeam} />
                  <div>
                    {b.name}
                    {b.isStriker && <Bat />}
                    {full && (
                      <small>
                        {b.out ? b.dismissal.kind + ' · ' + b.dismissal.bowlerName : 'not out'}
                      </small>
                    )}
                  </div>
                </div>
              </th>
              <td>
                <b>{b.runs}</b>
              </td>
              <td>{b.balls}</td>
              <td>{b.fours}</td>
              <td>{b.sixes}</td>
              <td>{rate(b.strikeRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {full ? (
        <div className="totals">
          <div className="row">
            <b>Extras</b>
            {c.extras.total} (Wd {c.extras.wides}, Nb {c.extras.noBalls}, other {c.extras.other})
          </div>
          <div className="row">
            <b>Boundaries</b>
            {c.boundaries.fours} fours · {c.boundaries.sixes} sixes
          </div>
          <div className="row">
            <b>Total</b>
            <b>
              {c.runs}/{c.wickets} ({c.overs} ov)
            </b>
          </div>
        </div>
      ) : null}
      <table className="bowling">
        <thead>
          <tr>
            {['Bowler', 'O', 'R', 'W', 'Econ'].map((label) => (
              <th key={label}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {bowlers.map((b) => (
            <tr key={b.id}>
              <th scope="row">
                <div className="player">
                  <Jersey team={c.bowlingTeam} />
                  {b.name}
                </div>
              </th>
              <td>{b.overs}</td>
              <td>{b.runsConceded}</td>
              <td>
                <b>{b.wickets}</b>
              </td>
              <td>{rate(b.economy)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!bowlers.length && <p className="pad muted">Waiting for the first delivery</p>}
    </>
  );
}

export function Crease({ card, open }) {
  return (
    <section className="panel">
      <div className="row heading">
        <h2>
          <Activity />
          At the crease
        </h2>
        <button className="link" onClick={open}>
          Full scorecard <ArrowRight />
        </button>
      </div>
      <Players c={card} />
      <div className="partnership">
        <Handshake size={19} />
        Partnership{' '}
        <b>
          {card.partnership.runs} {card.partnership.runs === 1 ? 'run' : 'runs'}
        </b>{' '}
        ({card.partnership.balls} {card.partnership.balls === 1 ? 'ball' : 'balls'})
      </div>
    </section>
  );
}

export function Scorecard({ card, heading }) {
  const [first, select] = useState(false);
  const c = (first && card.previousInnings) || card;
  return (
    <section className="panel">
      <div className="heading row">
        <h2 ref={heading} tabIndex={-1}>
          <Table2 />
          Scorecard
        </h2>
        <div className="switch">
          {[card.previousInnings, card].filter(Boolean).map((i) => (
            <button key={i.innings} aria-pressed={i === c} onClick={() => select(i !== card)}>
              {short(i.battingTeam)} · {i.innings === 1 ? '1st' : '2nd'}
            </button>
          ))}
        </div>
      </div>
      <Players c={c} full />
      <div className="pad">
        <h3>Fall of wickets</h3>
        {c.fallOfWickets.map((w) => (
          <div className="row fall" key={w.seq}>
            <b>
              {w.score}/{w.wicket}
            </b>{' '}
            {w.dismissedBatterName}
            <span>{w.overs} ov</span>
          </div>
        ))}
        {!c.wickets && <p className="muted">No wickets yet</p>}
      </div>
    </section>
  );
}

function describe(ball) {
  if (ball.wicket) return 'OUT! ' + ball.batterName + ' ' + ball.dismissalKind;
  if (ball.kind !== 'legal')
    return (ball.kind === 'wide' ? 'Wide' : 'No ball') + ' · ' + ball.totalRuns + ' total';
  return (
    { 0: 'Dot ball', 1: 'Single', 4: 'FOUR!', 6: 'SIX!' }[ball.totalRuns] ||
    ball.totalRuns + ' runs'
  );
}
export function Feed({ balls, card, lines }) {
  const [filter, setFilter] = useState('All');
  const [limit, more] = useState(12);
  const all = groupedOvers(balls)
    .flatMap((over) => over.balls.map((b) => ({ ...b, over })))
    .reverse()
    .filter((b) => filter === 'All' || (filter === 'Wickets' ? b.wicket : b.batterRuns >= 4));
  return (
    <section className="panel feed" id="feed">
      <div className="heading row">
        <h2>
          <Radio />
          Ball by ball
        </h2>
        <select
          aria-label="Filter deliveries"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          {['All', 'Boundaries', 'Wickets'].map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </div>
      {all.slice(0, limit).map((b, i) => (
        <Fragment key={b.seq}>
          {b.over !== all[i - 1]?.over && (
            <h3 className="overHeading">
              Over {b.over.number} · {b.over.runs} {b.over.runs === 1 ? 'run' : 'runs'}
            </h3>
          )}
          <div className="delivery">
            <span className="muted">
              {b.label}
              <small>
                {short(b.innings === card.innings ? card.battingTeam : card.bowlingTeam)}
              </small>
            </span>
            <Ball value={token(b)} />
            <div>
              {b.bowlerName} to {b.batterName}
              <br />
              <b>{describe(b)}</b>
              {lines.has(b.seq) && (
                <p className="commentary">
                  <span className="ai" role="img" aria-label="AI commentary">
                    AI
                  </span>{' '}
                  {lines.get(b.seq)}
                </p>
              )}
            </div>
          </div>
        </Fragment>
      ))}
      {!all.length && <p className="pad muted">No matching deliveries yet</p>}
      {all.length > limit && (
        <button className="link pad" onClick={() => more(limit + 18)}>
          Show more deliveries
        </button>
      )}
    </section>
  );
}
