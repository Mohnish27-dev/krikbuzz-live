import { Fragment, useContext, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Activity,
  Handshake,
  MessageSquareText,
  Share2,
  Signal,
  Radio,
  RefreshCw,
  Table2,
} from 'lucide-react';
import { Crest, Jersey } from './Art';
import { useOnline } from './Connection';
import { Celebration } from './Moments';
import { AiMark, Panel } from './ui';
import { lastUpdated } from './savedMatch';
import { SavedScore } from './useMatch';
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

export function Team({ name, score, batting, fresh, added }) {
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
          <div className="figure">
            <div className="score">
              <strong key={score.runs + '-' + score.wickets} className={fresh ? 'pop' : undefined}>
                {score.runs}/{score.wickets}
              </strong>{' '}
              <span>({score.overs} ov)</span>
            </div>
            {/* Outside the score, so that nothing but the score itself animates in it. The
                announcer says what happened; this is only for the eye. */}
            {added && (
              <b key={added.seq} className="added" aria-hidden="true">
                +{added.runs}
              </b>
            )}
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
function Ball({ value, fresh }) {
  const color = { 4: 'four', 6: 'six', W: 'out' }[value] || (value.length > 1 ? 'extra' : '');
  return <span className={'ball ' + color + (fresh ? ' new' : '')}>{value}</span>;
}
export function StatusBadge({ status }) {
  return (
    <span className={'badge ' + status}>
      <i />
      {status}
    </span>
  );
}

// An abbreviation for the eye and its full name for a screen reader.
function Short({ text, name }) {
  return (
    <>
      <abbr aria-hidden="true">{text}</abbr>
      <span className="sr-only">{name}</span>
    </>
  );
}

// Says that the score on screen is an old one, and how old.
export function SavedNote({ match }) {
  if (!useContext(SavedScore)) return null;
  return (
    <p className="savedNote">
      <b>{lastUpdated(match.updatedAt)}</b>
      <span>Saved score. Chat and questions need a connection.</span>
    </p>
  );
}

// What the chasing side needs, or how much of the first innings is left.
export function Equation({ card: c }) {
  const balls = c.remainingBalls + (c.remainingBalls === 1 ? ' ball' : ' balls');
  if (c.target == null)
    return (
      <p className="equation">
        {short(c.battingTeam)} batting first <span>·</span> <b>{balls} left</b>
      </p>
    );
  const runs = c.target - c.runs;
  return (
    <p className="equation">
      {short(c.battingTeam)} need{' '}
      <b>
        {runs} {runs === 1 ? 'run' : 'runs'}
      </b>{' '}
      from <b>{balls}</b>
    </p>
  );
}

export function LastSix({ card: c }) {
  // Balls already bowled when the strip appears do not pop in.
  const [initialSeq] = useState(c.lastSeq);
  return (
    <div className="recent">
      Last 6{' '}
      <div className="group">
        {c.recentSix.map((value, i) => {
          const seq = c.lastSeq - c.recentSix.length + i + 1;
          return <Ball key={seq} value={value} fresh={seq > initialSeq} />;
        })}
        {Array.from({ length: 6 - c.recentSix.length }, (_, i) => (
          <span className="emptyBall" key={'empty' + i} />
        ))}
      </div>
    </div>
  );
}

// A retry that works takes the button away, and focus would fall to the page with it.
function RetryButton({ retry }) {
  const button = useRef(null);
  useLayoutEffect(() => {
    const element = button.current;
    return () => {
      if (document.activeElement !== element) return;
      // Once the page is updated: a first real match replaces the preview, heading and all.
      queueMicrotask(() => document.querySelector('h1')?.focus({ preventScroll: true }));
    };
  }, []);
  return (
    <button ref={button} onClick={retry}>
      <RefreshCw /> Retry
    </button>
  );
}

export function RetryBar({ status, retry }) {
  const online = useOnline();
  // The bar stays while a retry it started is connecting, so its button keeps the focus.
  const [asked, setAsked] = useState(null);
  if (status === 'Live' && asked) setAsked(null);
  const shown = status === 'Connecting' ? asked : status;
  // The offline bar says more than this one would.
  if (!online || !shown || shown === 'Live') return null;
  return (
    <div className="retry">
      {shown === 'Preview'
        ? 'Live feed unavailable · Local simulation'
        : 'Connection lost · Retrying'}
      <RetryButton
        retry={() => {
          setAsked(shown);
          retry();
        }}
      />
    </div>
  );
}

// `slim` leaves the score and the equation, so that a phone shows the screen's own content.
export function Hero({ card: c, match, status, joined, retry, slim, moments }) {
  const fresh = useFresh(c.runs + '-' + c.wickets, joined, status);
  const [notice, setNotice] = useState('');
  const saved = useContext(SavedScore);
  const { moment, added } = moments;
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
    <section className={slim ? 'hero slim' : 'hero'} aria-label="Match score">
      <div className="sky">
        <div className="meta row">
          <div className="group">
            <StatusBadge status={status} />
            <span>Match {c.currentGame}</span>
            <b>·</b>
            {total} overs<b>·</b>
            <span>{chasing ? '2nd' : '1st'} innings</span>
          </div>
          <div className="group">
            {/* A saved score says when in a line of its own, which every screen size shows. */}
            {!saved && (
              <span className="updated">
                <Signal />
                <span>Updated</span> {new Date(match.updatedAt).toLocaleTimeString('en-GB')}
              </span>
            )}
            <button className="icon" onClick={share} aria-label="Share match">
              <Share2 />
            </button>
          </div>
          {notice && (
            <span role="status" className="notice">
              {notice}
            </span>
          )}
        </div>
        <SavedNote match={match} />
        <div className="teams">
          <Team
            name={c.battingTeam}
            score={c}
            batting
            fresh={fresh}
            // Only beside the score that this ball made.
            added={added?.seq === c.lastSeq ? added : null}
          />
          <span className="vs" aria-hidden="true">
            VS
          </span>
          <Team name={c.bowlingTeam} score={c.previousInnings} />
        </div>
        <Equation card={c} />
      </div>
      <div className="heroBottom">
        <div className="rates">
          <span title="Current run rate">
            <Short text="CRR" name="Current run rate" /> <strong>{rate(c.runRate)}</strong>
          </span>
          {chasing ? (
            <>
              <span title="Required run rate">
                <Short text="RRR" name="Required run rate" />{' '}
                <strong>{rate(c.requiredRunRate)}</strong>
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
        <LastSix card={c} />
      </div>
      {c.lastResult && (
        <div className="previous">
          Last match <span>·</span> {resultText(c.lastResult)}
        </div>
      )}
      <RetryBar status={status} retry={retry} />
      <Celebration moment={moment} />
    </section>
  );
}

// Column headings, each with the name to read out where it is an abbreviation.
const BATTING = [
  ['Batter'],
  ['R', 'Runs'],
  ['B', 'Balls'],
  ['4s', 'Fours'],
  ['6s', 'Sixes'],
  ['SR', 'Strike rate'],
];
const BOWLING = [['Bowler'], ['O', 'Overs'], ['R', 'Runs'], ['W', 'Wickets'], ['Econ', 'Economy']];

function Head({ columns }) {
  return (
    <thead>
      <tr>
        {columns.map(([label, name]) => (
          <th key={label} scope="col">
            {name ? <Short text={label} name={name} /> : label}
          </th>
        ))}
      </tr>
    </thead>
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
        <caption className="sr-only">{c.battingTeam} batting</caption>
        <Head columns={BATTING} />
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
            {c.boundaries.fours} {c.boundaries.fours === 1 ? 'four' : 'fours'} ·{' '}
            {c.boundaries.sixes} {c.boundaries.sixes === 1 ? 'six' : 'sixes'}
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
        <caption className="sr-only">{c.bowlingTeam} bowling</caption>
        <Head columns={BOWLING} />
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
      {!bowlers.length && (
        <p className="pad muted">
          Waiting for the first delivery. The figures fill in from it, ball by ball.
        </p>
      )}
    </>
  );
}

export function Crease({ card, open }) {
  return (
    <Panel
      title="At the crease"
      icon={Activity}
      action={
        <button className="link" onClick={open}>
          Full scorecard <ArrowRight />
        </button>
      }
    >
      <Players c={card} />
      <div className="partnership">
        <Handshake />
        Partnership{' '}
        <b>
          {card.partnership.runs} {card.partnership.runs === 1 ? 'run' : 'runs'}
        </b>{' '}
        ({card.partnership.balls} {card.partnership.balls === 1 ? 'ball' : 'balls'})
      </div>
    </Panel>
  );
}

export function Scorecard({ card, heading }) {
  const [first, select] = useState(false);
  const c = (first && card.previousInnings) || card;
  return (
    <Panel
      title="Scorecard"
      icon={Table2}
      headingRef={heading}
      action={
        <div className="switch">
          {[card.previousInnings, card].filter(Boolean).map((i) => (
            <button key={i.innings} aria-pressed={i === c} onClick={() => select(i !== card)}>
              {short(i.battingTeam)} · {i.innings === 1 ? '1st' : '2nd'}
            </button>
          ))}
        </div>
      }
    >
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
        {!c.wickets && (
          <p className="muted">
            No wickets yet. Each one is listed here with the score it fell at.
          </p>
        )}
      </div>
    </Panel>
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
const EMPTY_FEED = {
  All: 'No balls yet. Each delivery appears here as it is bowled.',
  Boundaries: 'No boundaries yet. Fours and sixes appear here as they are hit.',
  Wickets: 'No wickets yet. Each dismissal appears here as it happens.',
};
// `full` is the Commentary screen: every ball so far, with the innings named at each over.
export function Feed({ balls, card, lines, full }) {
  const [filter, setFilter] = useState('All');
  const [limit, more] = useState(12);
  const team = (innings) => short(innings === card.innings ? card.battingTeam : card.bowlingTeam);
  const all = groupedOvers(balls)
    .flatMap((over) => over.balls.map((b) => ({ ...b, over })))
    .reverse()
    .filter((b) => filter === 'All' || (filter === 'Wickets' ? b.wicket : b.batterRuns >= 4));
  return (
    <Panel
      className="feed"
      id="feed"
      title={full ? 'Commentary' : 'Ball by ball'}
      icon={full ? MessageSquareText : Radio}
      action={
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
      }
    >
      {all.slice(0, full ? all.length : limit).map((b, i) => (
        <Fragment key={b.seq}>
          {b.over !== all[i - 1]?.over && (
            <h3 className="overHeading">
              {full && team(b.innings) + ' innings · '}
              Over {b.over.number} · {b.over.runs} {b.over.runs === 1 ? 'run' : 'runs'}
            </h3>
          )}
          <div className="delivery">
            <span className="muted">
              {b.label}
              <small>{team(b.innings)}</small>
            </span>
            <Ball value={token(b)} />
            <div>
              {b.bowlerName} to {b.batterName}
              <br />
              <b>{describe(b)}</b>
              {lines.has(b.seq) && (
                <p className="commentary">
                  <AiMark label="AI commentary" /> {lines.get(b.seq)}
                </p>
              )}
            </div>
          </div>
        </Fragment>
      ))}
      {!all.length && <p className="pad muted">{EMPTY_FEED[filter]}</p>}
      {!full && all.length > limit && (
        <button className="link pad" onClick={() => more(limit + 18)}>
          Show more deliveries
        </button>
      )}
    </Panel>
  );
}
