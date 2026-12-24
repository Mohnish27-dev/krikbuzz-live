import { randomUUID } from 'node:crypto';
import { errorCode, openConnection } from './redis.js';

export const CHAT_LIMIT = 5;
export const CHAT_WINDOW_MS = 10_000;
const ANSWER_MS = 500;

// One script, so no other command runs between the count and the add. The time is Redis's,
// so API instances with different clocks agree. Returns 0, or the milliseconds to wait.
const SCRIPT = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ${CHAT_WINDOW_MS})
if redis.call('ZCARD', KEYS[1]) >= ${CHAT_LIMIT} then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return oldest[2] + ${CHAT_WINDOW_MS} - now
end
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('PEXPIRE', KEYS[1], ${CHAT_WINDOW_MS})
return 0`;

function withTimeLimit(promise, ms) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(reject, ms, Object.assign(new Error('timed out'), { code: 'no answer' }));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// The chat limit counted in Redis. `fallback(userId)` counts it elsewhere while Redis cannot.
export function createLimiter({ url, fallback, logger = console }) {
  let closed = false;
  let down = false;

  function reportOutage(reason) {
    if (closed || down) return;
    down = true;
    logger.error?.(`Redis chat limit unavailable (${reason}); counting in PostgreSQL`);
  }

  function reportRecovery() {
    if (!down) return;
    down = false;
    logger.log?.('Redis chat limit restored');
  }

  // Without an offline queue, a command fails at once instead of waiting for a reconnect.
  const { client, stop } = openConnection({
    url,
    options: { disableOfflineQueue: true },
    onError: (error) => reportOutage(errorCode(error)),
    onSilence: reportOutage,
  });

  return {
    async allow(userId) {
      // While disconnected there is nothing to ask; the 'error' listener reports outages.
      if (!client.isReady) return fallback(userId);
      let retryAfterMs;
      try {
        const options = { keys: [`krikbuzz:chat:${userId}`], arguments: [randomUUID()] };
        retryAfterMs = await withTimeLimit(client.eval(SCRIPT, options), ANSWER_MS);
      } catch (error) {
        reportOutage(errorCode(error));
        return fallback(userId);
      }
      reportRecovery();
      return { allowed: retryAfterMs === 0, retryAfterMs };
    },
    async close() {
      closed = true;
      stop();
    },
  };
}
