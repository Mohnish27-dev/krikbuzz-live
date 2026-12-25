// Wicket notifications. Runs only on the instance that owns the simulator, after the ball
// is committed, so each wicket is sent once. Nothing here may delay or stop the live feed.
import { formatOvers } from './score.js';
import { endpointAllowed, PUSH_HOSTS, pushServiceOf, sendPush, vapidHeader } from './webpush.js';

// A wicket falls about every 30 s, so an old one is no news: a push service keeps a message
// until this long after the wicket, and we stop sending after half of it.
const NEWS_MS = 60_000;
const TOPIC = 'wicket';

// "Royal Challengers Bengaluru" -> "RCB". A one-word name stays whole.
function shortName(team) {
  const words = team.split(' ');
  return words.length > 1 ? words.map((word) => word[0]).join('') : team;
}

function dismissal({ dismissalKind, bowlerName }) {
  if (dismissalKind === 'caught') return `caught, b ${bowlerName}`;
  if (dismissalKind === 'bowled') return `b ${bowlerName}`;
  return 'out';
}

// `score` is the innings as it stood after this ball.
export function wicketMessage(ball, team, score) {
  return {
    title: `WICKET! ${ball.batterName} ${dismissal(ball)}`,
    body: `${shortName(team)} ${score.runs}/${score.wickets} (${formatOvers(score.legalBalls)} ov)`,
    tag: `wicket-${ball.matchId}`,
    url: `/?match=${encodeURIComponent(ball.matchId)}`,
  };
}

export function createPush({
  store,
  keys,
  hosts = PUSH_HOSTS,
  fetch,
  logger = console,
  sendersPerService = 10,
  timeoutMs = 10_000,
  roundMs = 30_000,
  closeMs = 2000,
  now = Date.now,
}) {
  // One controller for each request in flight. No signal outlives its request, because
  // whatever listens to a long-lived one is never freed.
  const inFlight = new Set();
  let closed = false;
  let cut = false;
  let waiting = null;
  let running = null;

  async function deliver(subscription, { payload, authorize, fellAt, counts }) {
    const controller = new AbortController();
    // The request's own limit, or what is left of the round if that is shorter. A timer can
    // fire a millisecond early by the clock, so a margin makes sure the round is then over.
    const limit = Math.min(timeoutMs, fellAt + roundMs - now() + 5);
    const timer = setTimeout(() => controller.abort(), limit);
    inFlight.add(controller);
    try {
      // Checked again here, in case a row was written some other way.
      if (!endpointAllowed(subscription.endpoint, hosts)) throw new Error('Host not allowed');
      const status = await sendPush({
        subscription,
        payload,
        authorization: authorize(subscription.endpoint),
        ttlSeconds: Math.ceil((fellAt + NEWS_MS - now()) / 1000),
        topic: TOPIC,
        signal: controller.signal,
        fetch,
      });
      if (status === 404 || status === 410) {
        // The browser unsubscribed, so this address will never work again.
        await store.removeGonePushSubscription(subscription.endpoint);
        counts.gone += 1;
      } else if (status >= 200 && status < 300) {
        counts.sent += 1;
      } else {
        counts.failed += 1;
      }
    } catch {
      // No retry: the next wicket is soon. The error can name the endpoint, so it is
      // counted and not logged.
      counts.failed += 1;
    } finally {
      clearTimeout(timer);
      inFlight.delete(controller);
    }
  }

  // Each push service has senders of its own, so a silent one cannot hold up the others.
  async function sendToService(subscriptions, round) {
    // The senders share one iterator, so each takes the next subscription when it is free.
    const next = subscriptions.values();
    const sender = async () => {
      for (const subscription of next) {
        if (cut || now() >= round.fellAt + roundMs) return;
        await deliver(subscription, round);
      }
    };
    const senders = Math.min(sendersPerService, subscriptions.length);
    await Promise.all(Array.from({ length: senders }, sender));
  }

  async function sendRound({ tick: { ball, match }, fellAt }) {
    // The stored match has moved on: after the last ball of an innings the teams have
    // already changed places.
    const team = match.currentInnings === ball.innings ? match.teamBatting : match.teamBowling;
    const score = await store.getInningsScore(ball);
    // A wicket that waited too long is dropped before it uses up anyone's time limit.
    if (now() >= fellAt + roundMs) return;
    const recipients = await store.claimPushRecipients(ball.matchId, team);
    if (recipients.length === 0) return;

    const payload = JSON.stringify(wicketMessage(ball, team, score));
    // One token for each push service in this round, as RFC 8292 encourages reuse.
    const tokens = new Map();
    const authorize = (endpoint) => {
      const { origin } = new URL(endpoint);
      if (!tokens.has(origin)) tokens.set(origin, vapidHeader(endpoint, keys));
      return tokens.get(origin);
    };

    const counts = { sent: 0, gone: 0, failed: 0 };
    const round = { payload, authorize, fellAt, counts };
    // Grouped by our own list, not by hostname: made-up subdomains of one service would
    // otherwise each get their own senders, and the total would have no limit.
    const services = Map.groupBy(recipients, ({ endpoint }) => pushServiceOf(endpoint, hosts));
    await Promise.all(Array.from(services.values(), (group) => sendToService(group, round)));
    const late = recipients.length - counts.sent - counts.gone - counts.failed;
    logger?.log?.(
      `Wicket push: ${counts.sent} sent, ${counts.gone} gone, ${counts.failed} failed` +
        (late > 0 ? `, ${late} not sent in time` : ''),
    );
  }

  async function drain() {
    while (waiting) {
      const wicket = waiting;
      waiting = null;
      try {
        await sendRound(wicket);
      } catch (error) {
        logger?.error?.('Could not send wicket notifications:', error.message);
      }
    }
    running = null;
  }

  return {
    // Returns at once. While a round is being sent, only the newest wicket waits.
    wicketFell(tick) {
      if (closed) return;
      // The round's time limit counts from now, the wait for an earlier round included.
      waiting = { tick, fellAt: now() };
      running ??= drain();
    },

    // How many requests are open.
    inFlight: () => inFlight.size,

    // Resolves when nothing is being sent or waiting.
    async settled() {
      await running;
    },

    // Gives the round in progress a short time, then cuts it off.
    async close() {
      closed = true;
      waiting = null;
      let timer;
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => {
          cut = true;
          for (const controller of inFlight) controller.abort();
          resolve();
        }, closeMs);
      });
      await Promise.race([running, deadline]);
      clearTimeout(timer);
    },
  };
}
