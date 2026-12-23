import { randomUUID } from 'node:crypto';
import { createClient, ErrorReply } from 'redis';

const CHANNEL_PREFIX = 'krikbuzz:match:';
// Outside the pattern that is subscribed to, so no instance receives it.
const PROBE_CHANNEL = 'krikbuzz:probe';
const RETRY_MS = 1000;
const PING_MS = 2000;
// Longer than PING_MS, so it only fires on silence, for example a handshake never answered.
const SOCKET_TIMEOUT_MS = 5000;

// Carries the simulator's events to the other API instances. It has the two functions of
// the hub that the simulator calls. PostgreSQL holds every ball, so an event lost here is
// recovered by the other hub on the next ball.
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

  // Never the whole text: an error from Redis can repeat what was sent to it. Its first
  // word is a code such as NOPERM, which says what to fix.
  function reportError(error) {
    const replyCode = error instanceof ErrorReply && /^[A-Z]+(?= |$)/.exec(error.message)?.[0];
    reportOutage(replyCode || error.code || error.constructor.name);
  }

  function reportRecovery() {
    if (!down || !publishing || !subscribed) return;
    if (!publisher.client.isReady || !subscriber.client.isReady) return;
    down = false;
    logger.log?.('Redis fan-out restored');
  }

  function openConnection(options) {
    const client = createClient({
      url,
      ...options,
      // We retry ourselves: close() cannot cancel the timer of the library's retry.
      socket: { reconnectStrategy: false, socketTimeout: SOCKET_TIMEOUT_MS },
    });
    let retry;
    let waitingForPong = false;

    function reconnect() {
      clearTimeout(retry);
      // A failure ends in another 'terminated', so there is nothing to catch here.
      retry = setTimeout(() => client.connect().catch(() => {}), RETRY_MS);
      retry.unref();
    }

    // A half-dead connection raises no error, and each publish restarts the socket timeout,
    // so an unanswered PING is what gives it away.
    const ping = setInterval(() => {
      if (!client.isReady) return;
      if (waitingForPong) {
        reportOutage('no reply to PING');
        client.destroy();
        reconnect();
        return;
      }
      waitingForPong = true;
      client
        .ping()
        .catch(() => {})
        .finally(() => {
          waitingForPong = false;
        });
    }, PING_MS);
    ping.unref();

    // For the whole life of the client: an 'error' nobody listens to ends the process.
    client.on('error', reportError);
    client.on('terminated', reconnect);
    // The HTTP server keeps the process alive, Redis should not. A connect or DNS lookup
    // already under way still holds it until it ends, which the library does not let us stop.
    client.unref();
    client.connect().catch(() => {});

    function stop() {
      clearTimeout(retry);
      clearInterval(ping);
      client.destroy();
    }

    return { client, stop };
  }

  // Never throws: the event comes from the network.
  function receive(message, channel) {
    if (closed) return;
    try {
      const { from, type, ball } = JSON.parse(message);
      if (from === instanceId) return;
      const matchId = channel.slice(CHANNEL_PREFIX.length);
      if (type === 'leaderboard') {
        hub.publishLeaderboard(matchId);
      } else if (type === 'ball' && Number.isInteger(ball?.seq) && ball.matchId === matchId) {
        hub.publishBall(matchId, ball);
      } else {
        logger.warn?.(`Dropped a malformed Redis event on "${channel}"`);
      }
    } catch (error) {
      logger.warn?.(`Dropped a Redis event on "${channel}": ${error.message}`);
    }
  }

  // Without an offline queue, events published during an outage are dropped, not stored.
  const publisher = openConnection({ disableOfflineQueue: true });
  const subscriber = openConnection();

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
    async close() {
      closed = true;
      clearTimeout(probeRetry);
      clearTimeout(subscribeRetry);
      publisher.stop();
      subscriber.stop();
    },
  };
}
