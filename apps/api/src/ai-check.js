// `npm run ai:check`: one harmless request to each configured provider for each AI feature,
// with that feature's own prompt, schema and checks, to prove the provider accepts them.
import { parseAnswer } from './ai.js';
import { classify, rosterPlayers } from './ask.js';
import { createModerator } from './chat.js';
import { checkLine } from './commentary.js';
import { DEMO_MATCH } from './db.js';
import { validateEnv } from './env.js';
import { commentaryPrompt, summaryPrompt } from './prompts.js';
import { createProviders } from './providers.js';
import { checkHighlights } from './summary.js';

const TIMEOUT_MS = 15_000;

const BALL = {
  batterName: 'R. Sharma',
  bowlerName: 'M. Siraj',
  kind: 'legal',
  totalRuns: 4,
  batterRuns: 4,
  wicket: false,
  dismissalKind: null,
};

const FACTS = [
  { id: 'total', kind: 'total', text: '24 runs for 1 wicket in 2.0 overs' },
  { id: 'fours', kind: 'fours', text: '3 fours off the bat' },
  { id: 'dots', kind: 'dots', text: '5 dot balls' },
];

// What each feature asks. `ai` stands in for the AI service and takes the feature's request.
const FEATURES = {
  moderation: (ai) => createModerator(ai)('What a lovely cover drive!'),
  commentary: (ai) =>
    ai.generate({
      prompt: commentaryPrompt(BALL),
      validate: (answer) => checkLine(answer?.line, BALL),
    }),
  ask: (ai) => classify(ai, 'How are the batters going?', rosterPlayers(DEMO_MATCH)),
  summary: (ai) =>
    ai.generate({
      prompt: summaryPrompt(FACTS),
      validate: (answer) => checkHighlights(answer, FACTS),
    }),
};

// Asks the provider directly, so one failing key is not hidden by a retry or the fallback.
async function check(provider, feature) {
  const startedAt = Date.now();
  let answer = {};
  let outcome = 'failed: not asked';
  const ai = {
    async generate({ prompt, validate }) {
      try {
        answer = await provider.call({ ...prompt, signal: AbortSignal.timeout(TIMEOUT_MS) });
        const value = parseAnswer(answer.text, validate);
        outcome = 'ok';
        return { value };
      } catch (error) {
        const status = error.httpStatus ? ` (HTTP ${error.httpStatus})` : '';
        outcome = `failed: ${error.code ?? 'bad-output'}${status}`;
        // An error from the provider carries the tokens of a refused answer.
        answer = answer.text === undefined ? error : answer;
        throw error;
      }
    },
  };
  // The outcome is already recorded, and an error's text may quote the answer.
  await FEATURES[feature](ai).catch(() => {});
  const ms = Date.now() - startedAt;
  const tokens = `${answer.inputTokens ?? 0} in, ${answer.outputTokens ?? 0} out`;
  console.log(
    `${provider.name} ${provider.model} ${feature} ${outcome}, ${ms} ms, tokens ${tokens}`,
  );
  return outcome === 'ok';
}

const providers = createProviders(validateEnv(process.env).ai);
if (providers.length === 0) {
  console.log('No AI provider is configured. Set GEMINI_API_KEY or the AI_FALLBACK_* settings.');
  process.exitCode = 1;
}
for (const provider of providers) {
  for (const feature of Object.keys(FEATURES)) {
    if (!(await check(provider, feature))) process.exitCode = 1;
  }
}
