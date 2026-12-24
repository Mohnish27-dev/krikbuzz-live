import { setTimeout as sleep } from 'node:timers/promises';
import { AiError } from './providers.js';

const OUTAGES = ['timeout', 'network', 'server'];
// An unusable answer is worth one more try, but one fan's text can cause it: never an outage.
const RETRYABLE = [...OUTAGES, 'bad-output'];
const RATE_LIMIT_MS = 60_000;
const MAX_COOLDOWN_MS = 60 * 60_000;
const ACCOUNT_MS = 5 * 60_000;
const OUTAGE_MS = 15_000;
const COUNT_LIMIT_MS = 2000;

export class AiUnavailable extends Error {
  // failures: [{ provider, code }], in the order the providers were considered.
  constructor(failures) {
    const list = failures.map(({ provider, code }) => `${provider} ${code}`).join(', ');
    super(`No AI provider could answer: ${list || 'none is configured'}`);
    this.name = 'AiUnavailable';
    this.failures = failures;
  }
}

// Returns the validated value of a model's answer, or throws.
export function parseAnswer(text, validate) {
  // Some gateways wrap the JSON in a Markdown code fence.
  const fenced = /^\s*```(?:json)?([\s\S]*?)```\s*$/i.exec(text);
  const value = validate(JSON.parse(fenced ? fenced[1] : text));
  if (value === undefined) throw new Error('The answer did not pass validation');
  return value;
}

// The store's statement limit does not cover waiting for a connection or a dead network link.
function withTimeLimit(promise, ms) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(reject, ms, new Error('timed out'));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export function createAi({
  providers,
  usage = null,
  logger = console,
  now = Date.now,
  wait = sleep,
}) {
  const coolingUntil = new Map();
  const failing = new Set();

  const isCooling = (name) => now() < (coolingUntil.get(name) ?? 0);
  const overLimit = (provider, used) => Boolean(provider.dailyLimit) && used >= provider.dailyLimit;

  // Today's requests, or null when they cannot be read. The call is then allowed.
  async function usedToday(name, limitMs = COUNT_LIMIT_MS) {
    if (!usage) return null;
    try {
      return await withTimeLimit(usage.countAiRequests(name), limitMs);
    } catch (error) {
      logger?.error?.('Could not read AI usage:', error.message);
      return null;
    }
  }

  // Not awaited: the answer must not wait for, or fail with, the bookkeeping.
  function record(row) {
    if (!usage) return;
    Promise.resolve()
      .then(() => usage.recordAiUsage(row))
      .catch((error) => logger?.error?.('Could not record AI usage:', error.message));
  }

  async function attempt(provider, { feature, prompt, validate }, timeoutMs) {
    const row = { provider: provider.name, model: provider.model, feature };
    let tokens = { inputTokens: 0, outputTokens: 0 };
    try {
      const signal = AbortSignal.timeout(Math.ceil(timeoutMs));
      const answer = await provider.call({ ...prompt, signal });
      tokens = { inputTokens: answer.inputTokens, outputTokens: answer.outputTokens };
      const value = parseAnswer(answer.text, validate);
      record({ ...row, ...tokens, failed: false });
      return value;
    } catch (error) {
      // Any other error is an answer we could not use. Its text may quote the answer.
      const failure =
        error instanceof AiError ? error : new AiError(provider.name, 'bad-output', tokens);
      const { inputTokens, outputTokens } = failure;
      record({ ...row, inputTokens, outputTokens, failed: true });
      throw failure;
    }
  }

  // So that a dead provider does not cost every request its timeout. The outage is logged
  // only when a cooldown starts, so one fan's text cannot write a pair of lines per message.
  function coolDown({ name, accountStatuses }, { code, httpStatus, retryAfterMs }, tries, hung) {
    let ms = 0;
    if (code === 'rate-limited') ms = Math.min(retryAfterMs ?? RATE_LIMIT_MS, MAX_COOLDOWN_MS);
    else if (accountStatuses.includes(httpStatus)) ms = ACCOUNT_MS;
    else if (code === 'timeout' ? hung : OUTAGES.includes(code) && tries === 2) ms = OUTAGE_MS;
    if (ms === 0) return;
    coolingUntil.set(name, Math.max(now() + ms, coolingUntil.get(name) ?? 0));
    if (!failing.has(name)) logger?.warn?.(`AI provider ${name} is failing: ${code}`);
    failing.add(name);
  }

  // At most two attempts. The caller has checked that there is time for the first.
  // `first` is true when no other provider has used any of this call's time.
  async function askProvider(provider, request, timeoutMs, deadline, first) {
    let hung = false;
    for (let tries = 1; ; tries += 1) {
      const left = deadline - now();
      // A timeout on leftover time is no proof of a hang: the provider may be healthy.
      const fair = left >= timeoutMs || (first && tries === 1);
      try {
        return await attempt(provider, request, Math.min(timeoutMs, left));
      } catch (failure) {
        if (failure.code === 'timeout' && fair) hung = true;
        // Jitter, so calls that failed together do not all retry together.
        const delay = 200 + Math.random() * 200;
        if (tries === 1 && RETRYABLE.includes(failure.code) && deadline - now() > delay) {
          await wait(delay);
          if (now() < deadline) continue;
        }
        if (failure.code !== 'blocked') coolDown(provider, failure, tries, hung);
        throw failure;
      }
    }
  }

  function reportSuccess(name) {
    if (failing.delete(name)) logger?.log?.(`AI provider ${name} has recovered`);
  }

  async function skipReason(provider, deadline) {
    if (isCooling(provider.name)) return 'cooling-down';
    if (provider.dailyLimit) {
      const limitMs = Math.max(0, Math.min(COUNT_LIMIT_MS, deadline - now()));
      if (overLimit(provider, await usedToday(provider.name, limitMs))) return 'over-limit';
    }
    return now() < deadline ? null : 'deadline';
  }

  // validate(value) returns the cleaned value, or throws or returns undefined if it is bad.
  async function generate({ feature, prompt, validate, timeoutMs = 8000, deadlineMs = 20_000 }) {
    const deadline = now() + deadlineMs;
    const failures = [];
    let first = true;
    for (const provider of providers) {
      const { name, model } = provider;
      const skipped = await skipReason(provider, deadline);
      if (skipped) {
        failures.push({ provider: name, code: skipped });
        continue;
      }
      try {
        const request = { feature, prompt, validate };
        const value = await askProvider(provider, request, timeoutMs, deadline, first);
        reportSuccess(name);
        return { value, provider: name, model };
      } catch (failure) {
        // A refusal is an answer, not an outage: the other provider is not asked.
        if (failure.code === 'blocked') {
          reportSuccess(name);
          throw failure;
        }
        first = false;
        failures.push({ provider: name, code: failure.code });
      }
    }
    throw new AiUnavailable(failures);
  }

  function status() {
    return Promise.all(
      providers.map(async (provider) => {
        const { name, model, dailyLimit } = provider;
        const used = await usedToday(name);
        let state = isCooling(name) ? 'cooling-down' : 'ok';
        if (overLimit(provider, used)) state = 'over-limit';
        return { name, model, dailyLimit, usedToday: used, state };
      }),
    );
  }

  return { generate, status };
}
