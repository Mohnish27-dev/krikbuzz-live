import { randomUUID } from 'node:crypto';
import { errorCode, openConnection, RETRY_MS } from './redis.js';

const CHANNEL_PREFIX = 'krikbuzz:match:';
// Outside the pattern that is subscribed to, so no instance receives it.
const PROBE_CHANNEL = 'krikbuzz:probe';

// Checked because it goes straight to the fans' screens.
function isChatMessage(chat, matchId) {
  return (
    chat?.matchId === matchId &&
    Number.isInteger(chat.id) &&
    [chat.userId, chat.name, chat.text, chat.createdAt].every((field) => typeof field === 'string')
  );
}

const isCommentary = (line) => Number.isInteger(line?.seq) && typeof line.text === 'string';

const isSummary = (summary) =>
  [summary?.game, summary?.innings, summary?.runs, summary?.wickets, summary?.seq].every(
    Number.isInteger,
  ) &&
  typeof summary.team === 'string' &&
  typeof summary.overs === 'string' &&
  Array.isArray(summary.highlights) &&
  summary.highlights.length === 3 &&
  summary.highlights.every((line) => typeof line === 'string');

// Carries the simulator's, the chat's and the AI's events to the other API instances. It has
// the hub's publish functions. PostgreSQL holds every ball and message, so nothing lost here is gone:
// the other hub recovers a ball on the next one, and a chat message is in the history.
export function createRelay({ hub, url, logger = console }) {
  // Redis also sends us our own events; this is how they are recognised.
  const instanceId = randomUUID();
  let closed = false;
  let down = false;
  // What has worked: a publish on the current connection, and the subscription.
  let publishing = false;
  let subscribed = false;
  let probeRetry;
  let subscribeRetry;

  function reportOutage(reason) {
    if (closed || down) return;
    down = true;
    logger.error?.(`Redis fan-out unavailable (${reason}); retrying`);
  }

  const reportError = (error) => reportOutage(errorCode(error));

  function reportRecovery() {
    if (!down || !publishing || !subscribed) return;
    if (!publisher.client.isReady || !subscriber.client.isReady) return;
    down = false;
    logger.log?.('Redis fan-out restored');
  }

  const open = (options) =>
    openConnection({ url, options, onError: reportError, onSilence: reportOutage });

  // Never throws: the event comes from the network.
  function receive(message, channel) {
    if (closed) return;
    try {
      const { from, type, ball, message: chat, line, summary } = JSON.parse(message);
      if (from === instanceId) return;
      const matchId = channel.slice(CHANNEL_PREFIX.length);
      if (type === 'leaderboard') {
        hub.publishLeaderboard(matchId);
      } else if (type === 'ball' && Number.isInteger(ball?.seq) && ball.matchId === matchId) {
        hub.publishBall(matchId, ball);
      } else if (type === 'chat' && isChatMessage(chat, matchId)) {
        hub.publishChat(matchId, chat);
      } else if (type === 'commentary' && isCommentary(line)) {
        hub.publishCommentary(matchId, line);
      } else if (type === 'summary' && isSummary(summary)) {
        hub.publishSummary(matchId, summary);
      } else {
        logger.warn?.(`Dropped a malformed Redis event on "${channel}"`);
      }
    } catch (error) {
      logger.warn?.(`Dropped a Redis event on "${channel}": ${error.message}`);
    }
  }

  // Without an offline queue, events published during an outage are dropped, not stored.
  const publisher = open({ disableOfflineQueue: true });
  const subscriber = open();

  // After a reconnect the library subscribes again before 'ready', so 'subscribed' stays
  // true and this call sends nothing. A subscribe that failed is ours to repeat.
  async function subscribe() {
    clearTimeout(subscribeRetry);
    try {
      await subscriber.client.pSubscribe(`${CHANNEL_PREFIX}*`, receive);
      subscribed = true;
      reportRecovery();
    } catch (error) {
      reportError(error);
      // If the connection is gone, its next 'ready' calls us.
      if (closed || !subscriber.client.isReady) return;
      subscribeRetry = setTimeout(subscribe, RETRY_MS);
      subscribeRetry.unref();
    }
  }
  subscriber.client.on('ready', subscribe);

  // Not awaited by the callers, so a slow Redis never delays the simulator.
  async function publish(channel, event) {
    try {
      await publisher.client.publish(channel, JSON.stringify(event));
      publishing = true;
      // A ball got through, so there is nothing left to probe for.
      clearTimeout(probeRetry);
      reportRecovery();
    } catch (error) {
      // While disconnected a publish is expected to fail, and the client's 'error' listener
      // reports that. A publish that Redis refuses raises no 'error', so report it here.
      if (!publisher.client.isReady) return;
      publishing = false;
      reportError(error);
    }
  }

  // A standby publishes no balls, so this is how it learns that publishing works.
  async function probe() {
    clearTimeout(probeRetry);
    await publish(PROBE_CHANNEL, 'probe');
    // If the connection is gone, its next 'ready' calls us.
    if (publishing || closed || !publisher.client.isReady) return;
    probeRetry = setTimeout(probe, RETRY_MS);
    probeRetry.unref();
  }
  publisher.client.on('ready', () => {
    publishing = false;
    probe();
  });

  const send = (matchId, event) =>
    publish(`${CHANNEL_PREFIX}${matchId}`, { from: instanceId, ...event });

  return {
    // Our own fans first, directly, so Redis can never delay or lose anything for them.
    publishBall(matchId, ball) {
      hub.publishBall(matchId, ball);
      send(matchId, { type: 'ball', ball });
    },
    publishLeaderboard(matchId) {
      hub.publishLeaderboard(matchId);
      send(matchId, { type: 'leaderboard' });
    },
    publishChat(matchId, message) {
      hub.publishChat(matchId, message);
      send(matchId, { type: 'chat', message });
    },
    publishCommentary(matchId, line) {
      hub.publishCommentary(matchId, line);
      send(matchId, { type: 'commentary', line });
    },
    publishSummary(matchId, summary) {
      hub.publishSummary(matchId, summary);
      send(matchId, { type: 'summary', summary });
    },
    async close() {
      closed = true;
      clearTimeout(probeRetry);
      clearTimeout(subscribeRetry);
      publisher.stop();
      subscriber.stop();
    },
  };
}
