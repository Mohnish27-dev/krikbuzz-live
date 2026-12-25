import { useEffect } from 'react';
import { ChevronRight, MessagesSquare, Play, Sparkles, Target, Trophy } from 'lucide-react';
import { Skeleton } from './ui';
import { Equation, LastSix, RetryBar, SavedNote, StatusBadge, Team } from './Score';
import { cardFor } from './cricket';

const FEATURES = [
  ['predict', 'Predict', Target, 'Call the runs of the next over and earn points.'],
  ['chat', 'Fan chat', MessagesSquare, 'React to every ball with the other fans.'],
  ['ask', 'Ask the match', Sparkles, 'Get answers worked out from the balls bowled.'],
  ['leaderboard', 'Leaderboard', Trophy, 'See who is reading the game best.'],
];

function Preview({ live }) {
  const { state, status, retry } = live;
  if (!state)
    return (
      <div>
        <p className="sr-only" role="status">
          Loading match…
        </p>
        <Skeleton shape="scoreboard" rows={4} />
      </div>
    );
  const card = cardFor(state);
  return (
    <section className="hero preview" aria-label="Live match preview">
      <div className="sky">
        <div className="meta group">
          <StatusBadge status={status} />
          Match {card.currentGame}
          <b>·</b>
          {state.match.oversPerInnings} overs
        </div>
        <SavedNote match={state.match} />
        <div className="teams">
          <Team name={card.battingTeam} score={card} batting />
          <Team name={card.bowlingTeam} score={card.previousInnings} />
        </div>
        <Equation card={card} />
      </div>
      <div className="heroBottom">
        <LastSix card={card} />
      </div>
      <RetryBar status={status} retry={retry} />
    </section>
  );
}

function Welcome({ account, signIn }) {
  if (account) return <p className="welcome">Welcome, {account.name}. You are signed in.</p>;
  return (
    <div className="welcome">
      <p>Create a free account to predict and chat.</p>
      <div className="group">
        <button className="secondary" onClick={() => signIn('Sign in')}>
          Sign in or create account
        </button>
      </div>
    </div>
  );
}

export function Landing({ live, account, signIn, go }) {
  useEffect(() => {
    document.title = 'Home · Krikbuzz Live';
  }, []);
  return (
    <div className="landing">
      <div className="intro">
        <p className="eyebrow">LIVE CRICKET, BALL BY BALL</p>
        <h1 tabIndex={-1}>Watch the match. Call the next over.</h1>
        <p className="lead">
          Follow a simulated match as it happens, predict each over and talk it through with other
          fans.
        </p>
        <button className="primary" onClick={() => go('live')}>
          <Play />
          Watch live
        </button>
        <Welcome account={account} signIn={signIn} />
      </div>
      <Preview live={live} />
      <ul className="features">
        {FEATURES.map(([screen, name, Icon, text]) => (
          <li key={screen}>
            <button className="panel pad feature" onClick={() => go(screen)}>
              <Icon />
              <span>
                <b>{name}</b>
                <small>{text}</small>
              </span>
              <ChevronRight />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
