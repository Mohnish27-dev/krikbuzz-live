import { useEffect, useRef } from 'react';
import { Bell, MessageSquareText, ShieldCheck, Sparkles } from 'lucide-react';
import { Hero, Crease, Scorecard, Feed } from './Score';
import { Ask } from './Ask';
import { Chat } from './Chat';
import { Predict } from './Predict';
import { LatestSummary, Summaries } from './Summary';
import { Board } from './Board';
import { Performance } from './Performance';
import { Admin } from './Admin';
import { useMoments } from './Moments';
import { useFan } from './useFan';
import { useCommentary } from './useCommentary';
import { useSummaries } from './useSummaries';
import { useAsk } from './useAsk';
import { cardFor, short } from './cricket';

const TITLES = {
  live: 'Live',
  scorecard: 'Scorecard',
  commentary: 'Commentary',
  predict: 'Predict',
  leaderboard: 'Leaderboard',
  chat: 'Fan chat',
  ask: 'Ask the match',
  admin: 'Admin',
};

// The screens that are not in the main navigation.
function MoreScreens({ screen, admin, go }) {
  const screens = [
    ['commentary', MessageSquareText],
    ['ask', Sparkles],
    admin && ['admin', ShieldCheck],
  ].filter(Boolean);
  return (
    <nav className="moreScreens" aria-label="More screens">
      {screens.map(([name, Icon]) => (
        <button
          key={name}
          onClick={() => go(name)}
          aria-current={screen === name ? 'page' : undefined}
        >
          <Icon />
          {TITLES[name]}
        </button>
      ))}
    </nav>
  );
}

// What each screen shows: its main column, then its side column.
function columns(screen, parts) {
  const { crease, latest, feed, scorecard, summaries, prediction, board, performance } = parts;
  const { askCard, conversation, chat, admin, commentary } = parts;
  const screens = {
    live: [
      [crease, latest, feed],
      [prediction, askCard],
    ],
    scorecard: [
      [scorecard, summaries],
      [prediction, askCard],
    ],
    commentary: [[commentary], [latest, prediction]],
    predict: [[prediction], [board]],
    leaderboard: [[board, performance], [prediction]],
    chat: [[chat], [prediction]],
    ask: [[conversation], [crease]],
    admin: [[admin], null],
  };
  return screens[screen];
}

export function Centre({ id, live, screen, go, account, expire, signIn }) {
  const { state, status, retry, joined, pushed, subscribe } = live;
  const card = cardFor(state);
  const { match, gameBalls } = state;
  const token = account?.token ?? null;
  const play = useFan({ id, state, status, joined, pushed, token, expire });
  // Here and not on their screens, so that nothing is lost while another screen is open.
  const lines = useCommentary({ id, state, joined, subscribe });
  const innings = useSummaries({ id, joined, subscribe });
  const chat = useAsk({ id, game: match.currentGame });
  const moments = useMoments(subscribe);
  const scorecardHeading = useRef(null);
  const teams = short(card.battingTeam) + ' v ' + short(card.bowlingTeam);
  useEffect(() => {
    const score = short(card.battingTeam) + ' ' + card.runs + '/' + card.wickets;
    document.title = TITLES[screen] + ' · ' + score + ' · Krikbuzz Live';
  }, [screen, card.battingTeam, card.runs, card.wickets]);

  const feed = { balls: gameBalls, card, lines };
  const ask = { chat, status, open: () => go('ask') };
  const predict = () => signIn('Sign in to predict');
  const [main, side] = columns(screen, {
    crease: <Crease key="crease" card={card} open={() => go('scorecard')} />,
    latest: <LatestSummary key="latest" summaries={innings.summaries} />,
    feed: <Feed key="feed" {...feed} />,
    commentary: <Feed key="commentary" {...feed} full />,
    scorecard: <Scorecard key={match.currentGame} card={card} heading={scorecardHeading} />,
    summaries: <Summaries key="summaries" {...innings} heading={scorecardHeading} />,
    prediction: (
      <Predict key="prediction" play={play} details={screen === 'predict'} signIn={predict} />
    ),
    board: <Board key="board" play={play} userId={account?.id} />,
    performance: (
      <Performance
        key="performance"
        play={play}
        signIn={() => signIn('Sign in to see your performance')}
        predict={() => go('predict')}
      />
    ),
    chat: (
      <Chat
        key="chat"
        id={id}
        status={status}
        joined={joined}
        subscribe={subscribe}
        account={account}
        expire={expire}
        signIn={() => signIn('Sign in to chat')}
      />
    ),
    askCard: <Ask key="ask" {...ask} />,
    conversation: <Ask key="conversation" {...ask} full />,
    admin: (
      <Admin
        key={'admin' + token}
        id={id}
        state={state}
        status={status}
        account={account}
        expire={expire}
        signIn={() => signIn('Sign in as an admin')}
      />
    ),
  });

  return (
    <>
      <h1 className="sr-only" tabIndex={-1}>
        {TITLES[screen]} · {teams}
      </h1>
      <Hero
        card={card}
        match={match}
        status={status}
        joined={joined}
        retry={retry}
        slim={screen !== 'live'}
        moments={moments}
      />
      {/* One short line for screen readers, kept outside the screens so it is never remounted. */}
      <p className="sr-only" role="status">
        {play.news}
      </p>
      <div className="secondRow">
        <MoreScreens screen={screen} admin={account?.role === 'admin'} go={go} />
        {screen === 'live' && (
          <button
            className="alertsEntry"
            aria-label="Wicket alerts"
            title="Wicket alerts"
            onClick={() => signIn(account ? undefined : 'Sign in for wicket alerts', true)}
          >
            <Bell />
          </button>
        )}
      </div>
      <div key={screen} className={side ? 'columns' : 'columns single'} data-screen={screen}>
        <div className="stack">{main}</div>
        {side && <aside className="stack">{side}</aside>}
      </div>
    </>
  );
}
