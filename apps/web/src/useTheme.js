import { useEffect, useRef, useState } from 'react';

// index.html reads the same key and values before first paint.
const KEY = 'krik-theme';
const DARK = '(prefers-color-scheme: dark)';

// Storage can be blocked or hold anything: only the two theme names count as a choice.
function storedTheme() {
  try {
    const stored = localStorage.getItem(KEY);
    return stored === 'light' || stored === 'dark' ? stored : null;
  } catch {
    return null;
  }
}

function show(theme) {
  document.documentElement.dataset.theme = theme;
  // The colour of the browser's own bar. Both values are written in index.html.
  const meta = document.querySelector('meta[name="theme-color"]');
  meta.content = meta.dataset[theme];
}

export function useTheme() {
  // index.html has already set it, so the first render matches what is painted.
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme);
  // Kept in memory too, so a choice holds for this visit even when storage is blocked.
  const chosen = useRef(storedTheme());

  useEffect(() => show(theme), [theme]);

  // Without a choice of their own, the reader gets the system's theme as it changes.
  useEffect(() => {
    const system = window.matchMedia(DARK);
    const follow = () => {
      if (!chosen.current) setTheme(system.matches ? 'dark' : 'light');
    };
    // Another open tab saved a choice. Its own tab does not get this event.
    const share = ({ key }) => {
      if (key !== KEY) return;
      chosen.current = storedTheme();
      if (chosen.current) setTheme(chosen.current);
      else follow();
    };
    system.addEventListener('change', follow);
    window.addEventListener('storage', share);
    return () => {
      system.removeEventListener('change', follow);
      window.removeEventListener('storage', share);
    };
  }, []);

  function toggle() {
    const next = theme === 'dark' ? 'light' : 'dark';
    chosen.current = next;
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* Blocked storage: the choice lasts as long as the page is open. */
    }
    setTheme(next);
  }

  return [theme, toggle];
}
