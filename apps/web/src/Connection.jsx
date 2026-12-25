import { useEffect, useState, useSyncExternalStore } from 'react';
import { CircleCheck, WifiOff } from 'lucide-react';

const BACK_MS = 4000;

function listen(changed) {
  window.addEventListener('online', changed);
  window.addEventListener('offline', changed);
  return () => {
    window.removeEventListener('online', changed);
    window.removeEventListener('offline', changed);
  };
}

// What the browser says about its own network. A server that is down does not change it.
export const useOnline = () => useSyncExternalStore(listen, () => navigator.onLine);

// The bar under the header: offline for as long as it lasts, then back online for a moment.
export function Connection({ live, online }) {
  const { back, state, status } = live;
  const [seen, setSeen] = useState(null);
  useEffect(() => {
    if (!back) return;
    const timer = setTimeout(() => setSeen(back), BACK_MS);
    return () => clearTimeout(timer);
  }, [back]);

  if (!online)
    return (
      <p className="netbar offline">
        <WifiOff />
        <span>
          You are offline
          {/* The preview is sample data, so it has no last update to name. */}
          {state &&
            status !== 'Preview' &&
            ' · Last update ' + new Date(state.match.updatedAt).toLocaleTimeString('en-GB')}
        </span>
      </p>
    );
  if (!back || back === seen || status !== 'Live') return null;
  return (
    <p className="netbar back">
      <CircleCheck />
      <span>
        Back online
        {back.balls > 0 && ` · ${back.balls} ${back.balls === 1 ? 'ball' : 'balls'} caught up`}
      </span>
    </p>
  );
}
