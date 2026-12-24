import { createClient, ErrorReply } from 'redis';

export const RETRY_MS = 1000;
const PING_MS = 2000;
// Longer than PING_MS, so it only fires on silence, for example a handshake never answered.
const SOCKET_TIMEOUT_MS = 5000;

// Never the whole text: an error from Redis can repeat what was sent to it. Its first
// word is a code such as NOPERM, which says what to fix.
export function errorCode(error) {
  const replyCode = error instanceof ErrorReply && /^[A-Z]+(?= |$)/.exec(error.message)?.[0];
  return replyCode || error.code || error.constructor.name;
}

// One connection that keeps reconnecting until stop(). onError gets the client's errors and
// onSilence is told when the connection is replaced because it stopped answering.
export function openConnection({ url, onError, onSilence, options }) {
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
      onSilence('no reply to PING');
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
  client.on('error', onError);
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
