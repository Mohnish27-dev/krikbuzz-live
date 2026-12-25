import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { Radio, Table2, Target, Trophy, MessagesSquare, UserRound, Sun, Moon } from 'lucide-react';
import { Brand } from './Art';
import { Account } from './Account';
import { Centre } from './Centre';
import { Connection, useOnline } from './Connection';
import { Landing } from './Landing';
import { Announcer } from './Moments';
import { ErrorBoundary, Skeleton } from './ui';
import { useAccount } from './useAccount';
import { SavedScore, useMatch } from './useMatch';
import { useRoute } from './useRoute';
import { useTheme } from './useTheme';
import '@fontsource-variable/dm-sans';
import './styles.css';

const tabs = [
  ['Live', 'live', Radio],
  ['Scorecard', 'scorecard', Table2],
  ['Predict', 'predict', Target],
  ['Leaderboard', 'leaderboard', Trophy],
  ['Fan chat', 'chat', MessagesSquare],
];
const DEMO = 'demo';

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

function Header({ screen, go, home, account, signIn }) {
  return (
    <header>
      <div className="shell bar">
        <button onClick={home} aria-label="Krikbuzz home">
          <Brand />
        </button>
        <nav aria-label="Match centre">
          {tabs.map(([name, target, Icon]) => (
            <button
              key={target}
              onClick={() => go(target)}
              aria-current={screen === target ? 'page' : undefined}
            >
              <Icon />
              {name}
            </button>
          ))}
        </nav>
        <div className="group">
          <ThemeButton />
          <button className="login" onClick={() => signIn()}>
            <UserRound />
            <span>{account?.name || 'Sign in'}</span>
          </button>
        </div>
      </div>
    </header>
  );
}

function NotFound({ watchDemo }) {
  useEffect(() => {
    document.title = 'Match not found · Krikbuzz Live';
  }, []);
  return (
    <div className="panel pad">
      <h1 tabIndex={-1}>Match not found</h1>
      <p>There is no match at this address.</p>
      <button className="primary" onClick={watchDemo}>
        Watch the demo match
      </button>
    </div>
  );
}

// Above every screen, and in view wherever the fan has scrolled to.
function Expired({ signIn }) {
  return (
    <div className="panel expired">
      <p role="alert">Your session expired. Sign in again.</p>
      <button className="secondary" onClick={() => signIn()}>
        Sign in
      </button>
    </div>
  );
}

// One connection for the landing page and the match centre of the same match. The bar and the
// announcer come first and stay, whatever the screen below them is showing.
function Page({ id, screen, ...props }) {
  const live = useMatch(id);
  // Some browsers call it offline without Wi-Fi even when the server is this same computer. A
  // match that is live settles it, and so might one that is still connecting.
  const online = useOnline() || ['Live', 'Connecting'].includes(live.status);
  return (
    <SavedScore.Provider value={live.saved}>
      <Connection live={live} online={online} />
      <Announcer live={live} online={online} screen={screen} />
      <Screen id={id} live={live} screen={screen} {...props} />
    </SavedScore.Provider>
  );
}

function Screen({ id, live, screen, ...props }) {
  const { go } = props;
  if (!screen) return <Landing live={live} {...props} />;
  if (live.missing) return <NotFound watchDemo={() => go('live', DEMO)} />;
  if (!live.state)
    return (
      <>
        <h1 className="sr-only" tabIndex={-1}>
          Krikbuzz Live match centre
        </h1>
        <p className="sr-only" role="status">
          Loading match…
        </p>
        <Skeleton shape={screen === 'live' ? 'scoreboard' : 'scoreboard slim'} rows={4} />
        <div className="panel pad">
          <Skeleton shape="rows" rows={5} />
        </div>
      </>
    );
  return <Centre key={live.state.match.id} id={id} live={live} screen={screen} {...props} />;
}

// A button that goes away with its screen or with signing in would leave the focus nowhere.
function useFocusHeading(place) {
  const last = useRef(place);
  useEffect(() => {
    if (last.current === place) return;
    last.current = place;
    if (document.activeElement === document.body)
      document.querySelector('h1')?.focus({ preventScroll: true });
  }, [place]);
}

function App() {
  const route = useRoute();
  const id = route.match ?? DEMO;
  const { account, expired, save, expire } = useAccount();
  const [modal, setModal] = useState(null);
  // `stay` keeps the dialog open after signing in, for what the fan came to do in it.
  const signIn = (reason, stay = false) => setModal({ reason, stay });
  // A screen of the match on view, or of the match named.
  const go = (screen, match = id) => route.go(match, screen);
  useFocusHeading([route.match, route.screen, account?.id].join(' '));
  const content = useRef(null);
  // Without following the link, which would add a step to the history.
  function skip(event) {
    event.preventDefault();
    content.current.focus();
  }
  return (
    <>
      <a className="skip" href="#content" onClick={skip}>
        Skip to content
      </a>
      <Header
        screen={route.screen}
        go={go}
        home={() => route.go(null)}
        account={account}
        signIn={signIn}
      />
      <main className="shell" id="content" ref={content} tabIndex={-1}>
        {expired && <Expired signIn={signIn} />}
        <ErrorBoundary place={[route.match, route.screen].join(' ')}>
          <Page
            key={id}
            id={id}
            screen={route.screen}
            go={go}
            account={account}
            expire={expire}
            signIn={signIn}
          />
        </ErrorBoundary>
      </main>
      {modal && (
        <Account
          account={account}
          reason={modal.reason}
          close={() => setModal(null)}
          matchId={id}
          // Closed, so that the notice about the session is in view and announced.
          expire={() => {
            expire();
            setModal(null);
          }}
          save={(user, token) => {
            save(user, token);
            setModal(user && modal.stay ? {} : null);
          }}
        />
      )}
    </>
  );
}

createRoot(document.getElementById('root')).render(<App />);

// Only the built page has a worker. Without one the page works as before, so a failure is silent.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
