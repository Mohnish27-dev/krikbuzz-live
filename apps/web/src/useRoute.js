import { useEffect, useState } from 'react';

const SCREENS = [
  'live',
  'scorecard',
  'commentary',
  'predict',
  'leaderboard',
  'chat',
  'ask',
  'admin',
];

// `/` is the landing page, `?match=` a match centre and `&screen=` one of its screens.
function readRoute() {
  const params = new URLSearchParams(location.search);
  const match = params.get('match') || null;
  const screen = params.get('screen');
  return { match, screen: match && (SCREENS.includes(screen) ? screen : 'live') };
}

function address(match, screen) {
  if (!match) return '/';
  const params = new URLSearchParams({ match });
  if (screen !== 'live') params.set('screen', screen);
  return '/?' + params;
}

export function useRoute() {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const back = () => setRoute(readRoute());
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  function go(match, screen = match && 'live') {
    // Choosing the screen already open must not make Back seem to do nothing.
    if (match !== route.match || screen !== route.screen) {
      history.pushState(null, '', address(match, screen));
      setRoute({ match, screen });
    }
    window.scrollTo(0, 0);
  }
  return { ...route, go };
}
