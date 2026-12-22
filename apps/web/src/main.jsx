import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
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
} from 'lucide-react';
import { Brand } from './Art';
import { Hero, Crease, Scorecard, Feed } from './Score';
import { usePicks, Predict, Board, Chat, Ask } from './Fan';
import { request, useMatch } from './useMatch';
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
const guest = { id: 'guest', name: 'Guest' };

function Account({ account, save, close }) {
  const dialog = useRef(null);
  const [signup, toggle] = useState(false);
  const [error, warn] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    dialog.current.showModal();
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
      save(data.user);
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

function Centre({ state, status, retry, tab, navigate, fan }) {
  const card = cardFor(state);
  const { match, gameBalls } = state;
  const picks = usePicks(state, fan);
  const prediction = (
    <Predict
      key={picks.game + '-' + picks.key}
      data={picks}
      details={tab === 2}
      offline={!['Preview', 'Live'].includes(status)}
    />
  );
  const feed = <Feed balls={gameBalls} card={card} />;
  const ask = <Ask key={match.currentGame} card={card} balls={gameBalls} />;
  useEffect(() => {
    document.title =
      short(card.battingTeam) + ' ' + card.runs + '/' + card.wickets + ' · Krikbuzz Live';
  }, [card.battingTeam, card.runs, card.wickets]);
  return (
    <>
      <Hero card={card} match={match} status={status} retry={retry} />
      {tab === 0 && (
        <div className="jump">
          <button onClick={() => document.getElementById('feed').scrollIntoView()}>
            <Radio size={16} />
            Ball by ball
          </button>
          <button onClick={() => document.getElementById('ask').scrollIntoView()}>
            <Sparkles size={16} />
            Ask the match
          </button>
        </div>
      )}
      <div key={tab} className="columns">
        <div className="stack">
          {tab === 0 && <Crease card={card} open={() => navigate(1)} />}
          {tab === 1 && <Scorecard key={match.currentGame} card={card} />}
          {tab === 2 && prediction}
          {tab === 3 && <Board data={picks} />}
          {tab === 4 && <Chat match={match} fan={fan} />}
          {tab === 2 ? <Board data={picks} /> : feed}
        </div>
        <aside className="stack">
          {tab !== 2 && prediction}
          {ask}
        </aside>
      </div>
    </>
  );
}

function App() {
  const id = new URLSearchParams(location.search).get('match') || 'demo';
  const live = useMatch(id);
  const [tab, setTab] = useState(0);
  const [modal, open] = useState(false);
  const [account, setAccount] = useState(() =>
    JSON.parse(sessionStorage.getItem('krik-user') || 'null'),
  );
  function save(user) {
    const profile = user ? { id: user.id, name: user.name, email: user.email } : null;
    sessionStorage.setItem('krik-user', JSON.stringify(profile));
    setAccount(profile);
    open(false);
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
          <button className="login" onClick={() => open(true)}>
            <UserRound size={17} />
            <span>{account?.name || 'Sign in'}</span>
          </button>
        </div>
      </header>
      <main className="shell">
        <h1 className="sr-only">Krikbuzz Live match centre</h1>
        {live.state ? (
          <Centre
            key={live.state.match.id}
            {...live}
            tab={tab}
            navigate={navigate}
            fan={account ? { id: account.id, name: account.name } : guest}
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
