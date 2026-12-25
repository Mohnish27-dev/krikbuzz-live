import { createRoot } from 'react-dom/client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Radio,
  Table2,
  Target,
  Trophy,
  MessagesSquare,
  UserRound,
  X,
  LoaderCircle,
  Sparkles,
  Sun,
  Moon,
} from 'lucide-react';
import { Brand } from './Art';
import { Hero, Crease, Scorecard, Feed } from './Score';
import { Ask } from './Ask';
import { Chat } from './Chat';
import { Predict } from './Predict';
import { LatestSummary, Summaries } from './Summary';
import { Board } from './Board';
import { request, useMatch } from './useMatch';
import { useFan } from './useFan';
import { useCommentary } from './useCommentary';
import { useSummaries } from './useSummaries';
import { useTheme } from './useTheme';
import { cardFor, short } from './cricket';
import '@fontsource-variable/dm-sans';
import './styles.css';

const tabs = [
  ['Live', Radio],
  ['Scorecard', Table2],
  ['Predict', Target],
  ['Leaderboard', Trophy],
  ['Fan chat', MessagesSquare],
];

function Account({ account, save, close }) {
  const dialog = useRef(null);
  const [signup, toggle] = useState(false);
  const [error, warn] = useState('');
  const [busy, setBusy] = useState(false);
  // Closing before the dialog leaves the page hands focus back to the button that opened it.
  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    warn('');
    try {
      const data = await request('auth/' + (signup ? 'signup' : 'login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(e.target))),
      });
      save(data.user, data.token);
    } catch (err) {
      warn(err.message);
      setBusy(false);
    }
  }
  return (
    <dialog ref={dialog} aria-label="Account" onCancel={close}>
      <div className="row">
        <Brand />
        <button className="icon" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {account ? (
        <>
          <h2>{account.name}</h2>
          <p>{account.email}</p>
          <button className="primary" onClick={() => save(null)}>
            Sign out
          </button>
        </>
      ) : (
        <form onSubmit={submit}>
          <h2>{signup ? 'Create account' : 'Sign in'}</h2>
          {signup && (
            <label>
              Name
              <input name="name" required maxLength="80" autoComplete="name" />
            </label>
          )}
          <label>
            Email
            <input name="email" type="email" autoComplete="email" required />
          </label>
          <label>
            Password
            <input
              name="password"
              type="password"
              autoComplete={signup ? 'new-password' : 'current-password'}
              minLength={signup ? 8 : 1}
              maxLength="128"
              required
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={busy}>
            {busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
          </button>
          <button
            type="button"
            className="link"
            onClick={() => {
              toggle(!signup);
              warn('');
            }}
          >
            {signup ? 'Back to sign in' : 'Create an account'}
          </button>
        </form>
      )}
    </dialog>
  );
}

function ThemeButton() {
  const [theme, toggle] = useTheme();
  const dark = theme === 'dark';
  return (
    <button
      className="theme"
      onClick={toggle}
      aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
    >
      {dark ? <Sun /> : <Moon />}
    </button>
  );
}

function Centre({ id, live, tab, navigate, account, expired, expire, signIn }) {
  const { state, status, retry, joined, pushed, subscribe } = live;
  const card = cardFor(state);
  const { match, gameBalls } = state;
  const play = useFan({
    id,
    state,
    status,
    joined,
    pushed,
    token: account?.token ?? null,
    expire,
  });
  // Here and not in the feed, so that lines pushed while another tab is open are kept.
  const lines = useCommentary({ id, state, joined, subscribe });
  const innings = useSummaries({ id, joined, subscribe });
  const scorecardHeading = useRef(null);
  const prediction = <Predict play={play} details={tab === 2} expired={expired} signIn={signIn} />;
  const board = <Board play={play} userId={account?.id} />;
  const feed = <Feed balls={gameBalls} card={card} lines={lines} />;
  const ask = <Ask key={match.currentGame} id={id} status={status} />;
  useEffect(() => {
    document.title =
      short(card.battingTeam) + ' ' + card.runs + '/' + card.wickets + ' · Krikbuzz Live';
  }, [card.battingTeam, card.runs, card.wickets]);
  return (
    <>
      <Hero card={card} match={match} status={status} joined={joined} retry={retry} />
      {/* One short line for screen readers, kept outside the tabs so it is never remounted. */}
      <p className="sr-only" role="status">
        {play.news}
      </p>
      {tab === 0 && (
        <div className="jump">
          <button onClick={() => document.getElementById('feed').scrollIntoView()}>
            <Radio />
            Ball by ball
          </button>
          <button onClick={() => document.getElementById('ask').scrollIntoView()}>
            <Sparkles />
            Ask the match
          </button>
        </div>
      )}
      <div key={tab} className="columns">
        <div className="stack">
          {tab === 0 && <Crease card={card} open={() => navigate(1)} />}
          {tab === 0 && <LatestSummary summaries={innings.summaries} />}
          {tab === 1 && (
            <Scorecard key={match.currentGame} card={card} heading={scorecardHeading} />
          )}
          {tab === 1 && <Summaries {...innings} heading={scorecardHeading} />}
          {tab === 2 && prediction}
          {tab === 3 && board}
          {tab === 4 && (
            <Chat
              id={id}
              status={status}
              joined={joined}
              subscribe={subscribe}
              account={account}
              expire={expire}
              signIn={signIn}
            />
          )}
          {tab === 2 ? board : feed}
        </div>
        <aside className="stack">
          {tab !== 2 && prediction}
          {ask}
        </aside>
      </div>
    </>
  );
}

// Storage can be blocked and its content broken: both count as signed out.
function storedAccount() {
  try {
    const stored = JSON.parse(sessionStorage.getItem('krik-user'));
    // A profile saved without a token cannot call the API, so it counts as signed out too.
    return stored?.token ? stored : null;
  } catch {
    return null;
  }
}

function App() {
  const id = new URLSearchParams(location.search).get('match') || 'demo';
  const live = useMatch(id);
  const [tab, setTab] = useState(0);
  const [modal, open] = useState(false);
  const [account, setAccount] = useState(storedAccount);
  const [expired, setExpired] = useState(false);
  function keep(profile) {
    try {
      sessionStorage.setItem('krik-user', JSON.stringify(profile));
    } catch {
      /* Blocked storage: the fan stays signed in for as long as the page is open. */
    }
    setAccount(profile);
  }
  function save(user, token) {
    keep(user ? { id: user.id, name: user.name, email: user.email, token } : null);
    setExpired(false);
    open(false);
  }
  // Signs out without touching anything else on screen.
  function expire() {
    keep(null);
    setExpired(true);
  }
  function navigate(index) {
    setTab(index);
    window.scrollTo(0, 0);
  }
  return (
    <>
      <header>
        <div className="shell bar">
          <button onClick={() => navigate(0)} aria-label="Krikbuzz home">
            <Brand />
          </button>
          <nav aria-label="Match centre">
            {tabs.map(([name, Icon], i) => (
              <button
                key={name}
                onClick={() => navigate(i)}
                aria-current={tab === i ? 'page' : undefined}
              >
                <Icon />
                {name}
              </button>
            ))}
          </nav>
          <div className="group">
            <ThemeButton />
            <button className="login" onClick={() => open(true)}>
              <UserRound />
              <span>{account?.name || 'Sign in'}</span>
            </button>
          </div>
        </div>
      </header>
      <main className="shell">
        <h1 className="sr-only">Krikbuzz Live match centre</h1>
        {live.state ? (
          <Centre
            key={live.state.match.id}
            id={id}
            live={live}
            tab={tab}
            navigate={navigate}
            account={account}
            expired={expired}
            expire={expire}
            signIn={() => open(true)}
          />
        ) : (
          <div className="loader" role="status">
            <LoaderCircle />
            Loading match…
          </div>
        )}
      </main>
      {modal && <Account account={account} close={() => open(false)} save={save} />}
    </>
  );
}

createRoot(document.getElementById('root')).render(<App />);
