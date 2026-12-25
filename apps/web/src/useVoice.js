import { useEffect, useRef, useState } from 'react';

const CHOICE_KEY = 'krik-read-aloud';
const LANG = 'en-IN';
// The longest question the box takes.
const MAX_WORDS = 300;

const UNHEARD = 'Nothing was heard. Try again, or type your question.';
const UNSURE = 'Check the words, then press Ask.';
const BROKEN = 'Voice input did not work. Type your question instead.';
const REFUSED =
  'The microphone permission was refused. Allow it in your browser settings, or type your question.';
const PROBLEMS = {
  'not-allowed': REFUSED,
  'service-not-allowed': REFUSED,
  'audio-capture': 'No microphone was found. Type your question instead.',
  'no-speech': UNHEARD,
  network: 'The speech service could not be reached. Type your question instead.',
  // The browser gave up by itself, which needs no explaining.
  aborted: '',
};

// A score is read as cricket says it: "124 for 3", not a fraction.
export const spokenText = (text) => text.replace(/(\d+)\/(\d+)/g, '$1 for $2');

const Recognition = () => window.SpeechRecognition || window.webkitSpeechRecognition;
const hush = () => window.speechSynthesis?.cancel();

// True or false once the fan has used the switch, null before that.
function storedChoice() {
  try {
    return { on: true, off: false }[localStorage.getItem(CHOICE_KEY)] ?? null;
  } catch {
    return null;
  }
}

// The microphone and the spoken answers. It lives with the conversation, above the screens, so
// there is only ever one of each. `onWords` puts words in the box, `onQuestion` asks them.
export function useVoice({ onWords, onQuestion }) {
  const [listening, setListening] = useState(false);
  const [problem, setProblem] = useState('');
  const [choice, setChoice] = useState(storedChoice);
  const [spoke, setSpoke] = useState(false);
  // Until the fan chooses, answers are read once a question has been asked by voice.
  const reading = choice ?? spoke;
  const session = useRef(null);
  // What the box holds after unsure words, and what was typed before them.
  const unsure = useRef(null);
  const alive = useRef(true);
  // The browser calls back long after the render that started it.
  const latest = useRef(null);
  latest.current = { onWords, onQuestion, reading };

  // Ends listening and ignores whatever that session still reports.
  function abort({ keepWords = false } = {}) {
    const old = session.current;
    if (!old) return;
    session.current = null;
    old.recognition.abort();
    setListening(false);
    if (!keepWords) latest.current.onWords(old.draft);
  }

  // Starts listening, or finishes what is being heard. `box` is what the box holds now.
  function listen(box) {
    if (session.current) return session.current.recognition.stop();
    // Speaking again replaces unsure words, unless the fan has corrected them meanwhile.
    const draft = box === unsure.current?.box ? unsure.current.draft : box;
    hush();
    setProblem('');
    const recognition = new (Recognition())();
    recognition.lang = LANG;
    recognition.interimResults = true;
    const mine = { recognition, draft, heard: '', question: '', failed: false };
    recognition.onresult = ({ results }) => {
      if (session.current !== mine) return;
      const parts = Array.from(results);
      const words = parts
        .map((part) => part[0].transcript)
        .join('')
        .trim()
        .slice(0, MAX_WORDS);
      latest.current.onWords(words || draft);
      mine.heard = words;
      mine.question = parts.every((part) => part.isFinal) ? words : '';
    };
    recognition.onerror = ({ error }) => {
      if (session.current !== mine) return;
      mine.failed = true;
      setProblem(PROBLEMS[error] ?? BROKEN);
    };
    recognition.onend = () => {
      if (session.current !== mine) return;
      session.current = null;
      setListening(false);
      if (mine.question) {
        setSpoke(true);
        return latest.current.onQuestion(mine.question, draft);
      }
      if (mine.failed) return latest.current.onWords(draft);
      // Words that never became final are not asked. They stay, after anything typed before.
      const left = [draft, mine.heard].filter(Boolean).join(' ').slice(0, MAX_WORDS);
      unsure.current = { box: left, draft };
      latest.current.onWords(left);
      setProblem(mine.heard ? UNSURE : UNHEARD);
    };
    try {
      recognition.start();
    } catch {
      return setProblem(BROKEN);
    }
    session.current = mine;
    setListening(true);
  }

  function speak(answer) {
    if (!alive.current || !latest.current.reading || !window.speechSynthesis) return;
    const speech = new window.SpeechSynthesisUtterance(spokenText(answer));
    speech.lang = LANG;
    window.speechSynthesis.speak(speech);
  }

  function toggle() {
    hush();
    setChoice(!reading);
    try {
      localStorage.setItem(CHOICE_KEY, reading ? 'off' : 'on');
    } catch {
      // Not remembered, but it still holds on this page.
    }
  }

  useEffect(() => {
    alive.current = true;
    // Another tab changed the choice: this one follows.
    function follow({ key }) {
      if (key !== CHOICE_KEY) return;
      hush();
      setChoice(storedChoice());
    }
    window.addEventListener('storage', follow);
    // Some browsers go on speaking after the page has been left.
    window.addEventListener('pagehide', hush);
    return () => {
      alive.current = false;
      abort({ keepWords: true });
      hush();
      window.removeEventListener('storage', follow);
      window.removeEventListener('pagehide', hush);
    };
  }, []);

  return {
    supported: !!Recognition(),
    canRead: !!window.speechSynthesis,
    listening,
    problem,
    reading,
    listen,
    abort,
    speak,
    toggle,
    hush,
    dismiss: () => setProblem(''),
  };
}
