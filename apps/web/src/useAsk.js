import { useRef, useState } from 'react';
import { request } from './useMatch.js';

// The server may wait 9 s for the AI, which is more than the usual request waits.
const ASK_MS = 12_000;
const KEPT = 30;

const empty = (game) => ({ game, pairs: [], problem: null, text: '' });

// The conversation of one game. It lives above the screens, so it survives moving between them.
export function useAsk({ id, game }) {
  const [stored, setStored] = useState(() => empty(game));
  const count = useRef(0);
  const own = stored.game === game ? stored : empty(game);
  const waiting = own.pairs.some((pair) => !pair.answer);

  const edit = (text) => setStored((old) => ({ ...(old.game === game ? old : empty(game)), text }));

  // One question at a time, so a late answer can never replace a newer one.
  async function ask(question) {
    if (waiting || !question.trim()) return;
    const pair = { id: ++count.current, question, answer: null };
    setStored({ ...own, problem: null, pairs: [...own.pairs, pair].slice(-KEPT) });
    // An answer for an earlier game is dropped: its conversation is gone.
    const settle = (change) =>
      setStored((old) => (old.game === game ? { ...old, ...change(old) } : old));
    try {
      const { answer } = await request('matches/' + encodeURIComponent(id) + '/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question }),
        signal: AbortSignal.timeout(ASK_MS),
      });
      settle((old) => ({
        pairs: old.pairs.map((p) => (p.id === pair.id ? { ...p, answer } : p)),
        // Cleared only if the box still holds this question, not one typed meanwhile.
        text: old.text === question ? '' : old.text,
      }));
    } catch (error) {
      const message = error.status ? error.message : 'Could not reach the server. Try again.';
      settle((old) => ({
        pairs: old.pairs.filter((p) => p.id !== pair.id),
        // Named, because the box may hold something else by now.
        problem: { question, message },
        // A suggested question goes into the box too, ready to be sent again.
        text: old.text || question,
      }));
    }
  }

  return { pairs: own.pairs, problem: own.problem, text: own.text, waiting, edit, ask };
}
