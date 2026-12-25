import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import {
  Radio,
  Table2,
  Target,
  Trophy,
  MessagesSquare,
  UserRound,
  LoaderCircle,
  Sun,
  Moon,
} from 'lucide-react';
import { Brand } from './Art';
import { Account } from './Account';
import { Centre } from './Centre';
import { Landing } from './Landing';
import { useAccount } from './useAccount';
import { useMatch } from './useMatch';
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

// One connection for the landing page and the match centre of the same match.
function Page({ id, screen, ...props }) {
  const live = useMatch(id);
  const { go } = props;
  if (!screen) return <Landing live={live} {...props} />;
  if (live.missing) return <NotFound watchDemo={() => go('live', DEMO)} />;
  if (!live.state)
    return (
      <div className="loader" role="status">
        <h1 className="sr-only">Krikbuzz Live match centre</h1>
        <LoaderCircle />
        Loading match…
      </div>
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
  const signIn = (reason) => setModal({ reason });
  // A screen of the match on view, or of the match named.
  const go = (screen, match = id) => route.go(match, screen);
  useFocusHeading([route.match, route.screen, account?.id].join(' '));
  return (
    <>
      <Header
        screen={route.screen}
        go={go}
        home={() => route.go(null)}
        account={account}
        signIn={signIn}
      />
      <main className="shell">
        {expired && <Expired signIn={signIn} />}
        <Page
          key={id}
          id={id}
          screen={route.screen}
          go={go}
          account={account}
          expire={expire}
          signIn={signIn}
        />
      </main>
      {modal && (
        <Account
          account={account}
          reason={modal.reason}
          close={() => setModal(null)}
          save={(user, token) => {
            save(user, token);
            setModal(null);
          }}
        />
      )}
    </>
  );
}

createRoot(document.getElementById('root')).render(<App />);
