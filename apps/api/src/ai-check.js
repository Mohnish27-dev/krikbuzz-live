// `npm run ai:check`: one harmless request to each configured provider, to check the keys.
import { parseAnswer } from './ai.js';
import { validateEnv } from './env.js';
import { moderationPrompt } from './prompts.js';
import { createProviders } from './providers.js';

const TIMEOUT_MS = 15_000;

function readAbusive(value) {
  return typeof value?.abusive === 'boolean' ? value : undefined;
}

// Asks the provider directly, so one failing key is not hidden by a retry or the fallback.
async function check(provider) {
  const startedAt = Date.now();
  let answer;
  let outcome = 'ok';
  try {
    const prompt = moderationPrompt('What a lovely cover drive!');
    answer = await provider.call({ ...prompt, signal: AbortSignal.timeout(TIMEOUT_MS) });
    parseAnswer(answer.text, readAbusive);
  } catch (error) {
    const status = error.httpStatus ? ` (HTTP ${error.httpStatus})` : '';
    outcome = `failed: ${error.code ?? 'bad-output'}${status}`;
    answer ??= error;
  }
  const ms = Date.now() - startedAt;
  const tokens = `${answer.inputTokens ?? 0} in, ${answer.outputTokens ?? 0} out`;
  console.log(`${provider.name} ${provider.model} ${outcome}, ${ms} ms, tokens ${tokens}`);
  return outcome === 'ok';
}

const providers = createProviders(validateEnv(process.env).ai);
if (providers.length === 0) {
  console.log('No AI provider is configured. Set GEMINI_API_KEY or the AI_FALLBACK_* settings.');
  process.exitCode = 1;
}
for (const provider of providers) {
  if (!(await check(provider))) process.exitCode = 1;
}
