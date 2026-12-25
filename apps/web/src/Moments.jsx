import { useEffect, useRef, useState } from 'react';
import { resultText, short } from './cricket';

const CELEBRATE_MS = 1800;

// Only runs off the bat make a four or a six: four byes are not the batter's.
const kindOf = (ball) => (ball.wicket ? 'wicket' : { 4: 'four', 6: 'six' }[ball.batterRuns]);
const howOut = (ball) =>
  ball.dismissalKind === 'bowled'
    ? 'bowled by ' + ball.bowlerName
    : ball.dismissalKind + ' off ' + ball.bowlerName;

const endsInnings = (before, after) =>
  before.currentInnings !== after.currentInnings || before.currentGame !== after.currentGame;

// Clears a value a while after it was set. A new value starts its own time.
function useExpiry(value, clear, ms) {
  useEffect(() => {
    if (!value) return;
    const timer = setTimeout(() => clear(null), ms);
    return () => clearTimeout(timer);
  }, [value]);
}

// What the latest live ball gives the hero to show: a celebration and the runs just added.
export function useMoments(subscribe) {
  const [moment, setMoment] = useState(null);
  const [added, setAdded] = useState(null);
  const count = useRef(0);
  useEffect(
    () =>
      subscribe('delivery', ({ ball, before, after }) => {
        // Nobody would see it, and it must not be waiting when the page comes back.
        if (document.visibilityState === 'hidden') return;
        // The next innings starts from nothing, so its score has had nothing added.
        const runs = endsInnings(before, after) ? 0 : ball.totalRuns;
        setAdded(runs ? { seq: ball.seq, runs } : null);
        const kind = kindOf(ball);
        if (!kind) return;
        const detail = ball.batterName + (ball.wicket ? ' · ' + howOut(ball) : '');
        setMoment({ key: ++count.current, kind, detail });
      }),
    [subscribe],
  );
  useExpiry(moment, setMoment, CELEBRATE_MS);
  useExpiry(added, setAdded, CELEBRATE_MS);
  return { moment, added };
}

const WORDS = { four: 'Four', six: 'Six', wicket: 'Wicket' };

// Stumps with flying bails for a wicket, a ball and its trail for a boundary.
function MomentArt({ kind }) {
  if (kind === 'wicket')
    return (
      <svg viewBox="0 0 40 40" fill="currentColor">
        <path d="M9 14h4v22H9zM18 14h4v22h-4zM27 14h4v22h-4z" />
        <path className="bail left" d="M9 8h9v3H9z" />
        <path className="bail right" d="M22 8h9v3h-9z" />
      </svg>
    );
  return (
    <svg viewBox="0 0 40 40" fill="currentColor">
      <path className="trail" d="M2 33 22 17l4 5ZM4 23l12-8 1 3ZM13 38l12-12 3 2Z" />
      <circle cx="29" cy="13" r="9" />
    </svg>
  );
}

// Seen only: the announcer says it to a screen reader.
export function Celebration({ moment }) {
  if (!moment) return null;
  return (
    <div key={moment.key} className={'celebration ' + moment.kind} aria-hidden="true">
      <MomentArt kind={moment.kind} />
      <div>
        <b>{WORDS[moment.kind]}!</b>
        <span>{moment.detail}</span>
      </div>
    </div>
  );
}

// One sentence about a live ball, or nothing: a screen reader is not told about every ball.
// Worked out from the match before the ball, because the innings may be over by now.
function commentOn({ ball, before, after, result }) {
  const runs = before.runs + ball.totalRuns;
  const score = `${short(before.teamBatting)} ${runs} for ${before.wickets + Number(ball.wicket)}`;
  const kind = kindOf(ball);
  const ended = endsInnings(before, after);
  const balls = before.legalBalls + 1;
  const overEnded = ball.kind === 'legal' && balls % 6 === 0;
  const lines = [];
  if (kind)
    lines.push(`${WORDS[kind]}! ${ball.batterName}${ball.wicket ? ' ' + howOut(ball) : ''}`);
  if (ended) lines.push('End of innings: ' + score);
  else if (overEnded) lines.push(`End of over ${balls / 6}: ${score}`);
  else if (kind) lines.push(score);
  if (ended && before.currentInnings === 2) lines.push(resultText(result));
  return lines.join('. ');
}

const caughtUp = ({ balls }) =>
  balls > 0 ? `, ${balls} ${balls === 1 ? 'ball' : 'balls'} caught up` : '';

const scoreOf = ({ match }) => `${short(match.teamBatting)} ${match.runs} for ${match.wickets}`;

// What to say about the connection, if anything: that it went, and where the match stands when it
// is back. After a catch-up only the score, never the balls that were missed.
function connectionNews({ told, back }, { status, state, back: latest }, online) {
  if (!online) return told === 'offline' ? null : { told: 'offline', text: 'You are offline' };
  if (latest && latest !== back) {
    const text = 'Back online' + caughtUp(latest) + '. ' + scoreOf(state);
    return { back: latest, told: null, text };
  }
  // The network is back but the match is not: say nothing yet, and be ready to say it again.
  if (told === 'offline') return { told: 'lost', text: '' };
  if (status === 'Reconnecting' && !told) return { told: 'lost', text: 'Connection lost' };
  // Live with no count of missed balls: after an offline start, or one from a saved score.
  if (status === 'Live' && told) return { told: null, text: 'Back online. ' + scoreOf(state) };
  return null;
}

// The one polite live region for the match. It also names a screen the fan has moved to.
export function Announcer({ live, online, screen }) {
  const [news, setNews] = useState({ text: '', told: null, back: null });
  const { subscribe } = live;
  const watching = !!screen;
  const place = useRef(screen);
  const say = (text) => setNews((old) => ({ ...old, text }));
  // Worked out while rendering, so the words arrive with the change they are about.
  const change = connectionNews(news, live, online);
  if (change) setNews({ ...news, ...change });

  useEffect(() => {
    if (!watching) return;
    return subscribe('delivery', (delivery) => {
      const line = commentOn(delivery);
      if (line) say(line);
    });
  }, [subscribe, watching]);

  // Focus stays on the button the fan pressed, so the new heading has to be said. When the
  // button is gone, focus moves to the heading, which reads it anyway.
  useEffect(() => {
    if (place.current === screen) return;
    place.current = screen;
    if (document.activeElement !== document.body)
      say(document.querySelector('h1')?.textContent ?? '');
  }, [screen]);

  return (
    <p className="sr-only announcer" role="status">
      {news.text}
    </p>
  );
}
