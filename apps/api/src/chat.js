import { AiUnavailable } from './ai.js';
import { HttpError } from './http.js';
import { moderationPrompt } from './prompts.js';
import { AiError } from './providers.js';

// Control characters, direction marks, zero-width and soft-hyphen characters, BOM and the
// letters that show as blank. ZWJ and ZWNJ stay, because emoji and Indian scripts need them.
// Line breaks and tabs are whitespace.
const INVISIBLE =
  /(?!\s)\p{Cc}|[\u00AD\u115F\u1160\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\u2800\u3164\uFEFF]/gu;
// Real words stack a few combining marks at most; a tall stack draws over other messages.
// Joiners between the marks do not start a new count.
const MARK_STACK = /((?:\p{M}[\u200C\u200D]*){4})(?:[\u200C\u200D]*\p{M})+/gu;

// Not HTML-escaped: the text is stored as typed and React escapes it on screen.
export function cleanText(raw) {
  return raw
    .toWellFormed()
    .replace(INVISIBLE, '')
    .normalize('NFC')
    .replace(MARK_STACK, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// For matching only: without Latin accents and zero-width characters. Indic vowel signs are
// outside the accent range, so they stay.
function normalise(text) {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]|[\u200B-\u200D\u2060\uFEFF]/g, '')
    .toLowerCase();
}

// Only unmistakable abuse. A wrong refusal is worse than a miss, because the AI also checks.
const BANNED_WORDS = [
  ...['fuck', 'fucks', 'fucker', 'fuckers', 'fucking', 'fucked', 'motherfucker', 'motherfucking'],
  ...['bitch', 'bitches', 'bastard', 'bastards', 'asshole', 'arsehole', 'cunt'],
  ...['whore', 'whores', 'slut', 'sluts', 'nigger', 'nigga', 'faggot'],
  ...['madarchod', 'maderchod', 'behenchod', 'bhenchod', 'bhosdike', 'bhosdi', 'chutiya'],
  // Not "randi" in Latin letters: it is a real first name.
  ...['chutiye', 'gandu'],
  ...['मादरचोद', 'बहनचोद', 'भोसड़ीके', 'चूतिया', 'गांडू', 'रंडी'],
];

// Every letter may be repeated ("fuuuck"), but none may be left out ("as" is not "ass").
const stretched = (word) => [...normalise(word)].map((letter) => `${letter}+`).join('');
const BANNED = new RegExp(`^(?:${BANNED_WORDS.map(stretched).join('|')})$`, 'u');

// Three or more single letters in a row, as in "f.u.c.k" or "f u c k".
const SPELLED_OUT = /(?<![\p{L}\p{M}])(?:\p{L}[ ._-]+){2,}\p{L}(?![\p{L}\p{M}])/gu;
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' };

// Only in a word with a letter in it, so that a score such as 455 stays a number.
function readLeet(word) {
  return /\p{L}/u.test(word) ? word.replace(/[013457@$]/g, (sign) => LEET[sign]) : word;
}

export function hasBannedWord(text) {
  return (
    normalise(text)
      .replace(SPELLED_OUT, (letters) => letters.replace(/[ ._-]+/g, ''))
      // "!" means "i" only inside a word; at the end it is punctuation.
      .replace(/(?<=\p{L})!(?=\p{L})/gu, 'i')
      .split(/[^\p{L}\p{M}\p{N}@$]+/u)
      .some((word) => BANNED.test(readLeet(word)))
  );
}

const UNAVAILABLE = 'Chat is unavailable for a moment. Try again shortly.';

const readVerdict = (value) => (typeof value?.abusive === 'boolean' ? value.abusive : undefined);

export function createModerator(ai) {
  return async function isAbusive(text) {
    if (hasBannedWord(text)) return true;
    // No unchecked message is ever shown.
    if (!ai) throw new HttpError(503, UNAVAILABLE);
    try {
      const { value } = await ai.generate({
        feature: 'moderation',
        prompt: moderationPrompt(text),
        validate: readVerdict,
        // Two hanging attempts at the primary still leave time for the fallback.
        timeoutMs: 2500,
        deadlineMs: 8000,
      });
      return value;
    } catch (error) {
      // The provider refused to even read it.
      if (error instanceof AiError && error.code === 'blocked') return true;
      if (error instanceof AiUnavailable) throw new HttpError(503, UNAVAILABLE);
      throw error;
    }
  };
}
