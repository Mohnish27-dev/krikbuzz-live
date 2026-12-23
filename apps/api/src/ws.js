import { WebSocket, WebSocketServer } from 'ws';

const REPLAY_CHUNK_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 1000;

function parseSince(raw) {
  if (raw === null || raw === '') return 0;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function attachWebSocketHub(
  server,
  {
    store,
    path = '/ws',
    logger = console,
    heartbeatMs = 30_000,
    maxBufferedBytes = 1024 * 1024,
    maxBufferedEvents = 1000,
  },
) {
  // Clients only ever send pongs and close frames, so a small frame limit is enough.
  const wss = new WebSocketServer({ server, path, maxPayload: 16 * 1024 });
  // Capped by the live limit, so a finished replay leaves at most about one message over
  // it, not many MB that would get the client dropped as slow.
  const replayChunkBytes = Math.min(REPLAY_CHUNK_BYTES, maxBufferedBytes);
  // Map<matchId, Set<ClientEntry>>
  const subscriptions = new Map();

  function addClient(matchId, entry) {
    let set = subscriptions.get(matchId);
    if (!set) {
      set = new Set();
      subscriptions.set(matchId, set);
    }
    set.add(entry);
  }

  function removeClient(matchId, entry) {
    entry.closed = true;
    entry.buffer = [];
    const set = subscriptions.get(matchId);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0) {
      subscriptions.delete(matchId);
    }
  }

  function sendJson(socket, payload) {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(payload);
    }
  }

  // Sends replay balls in order. A replay can be many MB, so once a chunk is queued we
  // wait for it to be written out. This keeps the queue small, keeps pings from waiting
  // behind the whole replay, and each completed wait proves the client is still reading.
  // bufferedAmount alone cannot show that: it drops only when a whole batch is written.
  async function sendReplay(entry, balls) {
    const { socket } = entry;
    for (const ball of balls) {
      if (entry.closed || socket.readyState !== WebSocket.OPEN) return false;
      if (ball.seq <= entry.lastSentSeq) continue;
      entry.lastSentSeq = ball.seq;
      const message = JSON.stringify({ type: 'ball', ...ball });
      if (socket.bufferedAmount <= replayChunkBytes) {
        socket.send(message);
      } else {
        await new Promise((resolve) => {
          socket.send(message, (error) => {
            if (!error) socket.isAlive = true;
            resolve();
          });
        });
      }
    }
    return true;
  }

  wss.on('connection', async (socket, request) => {
    const entry = { socket, state: 'buffering', buffer: [], lastSentSeq: 0, closed: false };
    let matchId = null;
    const leave = () => removeClient(matchId, entry);
    const markAlive = () => {
      socket.isAlive = true;
    };
    // Attached first: a rejected socket can still emit 'error', which would crash
    // the process if nothing listened.
    socket.on('error', leave);
    socket.on('close', leave);
    socket.on('pong', markAlive);
    socket.on('message', markAlive);
    markAlive();

    let url;
    try {
      url = new URL(request.url ?? path, 'http://localhost');
    } catch {
      socket.close(1008, 'Invalid WebSocket URL');
      return;
    }

    const id = url.searchParams.get('matchId');
    const since = parseSince(url.searchParams.get('since'));
    if (!id || since === null) {
      socket.close(1008, 'Required: matchId and non-negative integer since');
      return;
    }

    // 1. Register in buffering mode BEFORE reading committed state from storage.
    matchId = id;
    entry.lastSentSeq = since;
    addClient(matchId, entry);

    // 2. Read committed snapshot H and all rows with since < seq <= H.
    let replay;
    try {
      replay = await store.getSnapshotAndBallsSince(matchId, since);
    } catch (error) {
      logger.error?.(`WebSocket replay failed for "${matchId}":`, error);
      if (!entry.closed) {
        leave();
        socket.close(1011, 'Replay query failed');
      }
      return;
    }

    if (entry.closed || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!replay) {
      leave();
      // Fixed text: ws throws on a reason over 123 bytes, and matchId is client input.
      socket.close(1008, 'Unknown matchId');
      return;
    }

    // 3. Send snapshot, replay rows, then live events buffered meanwhile, deduplicating.
    // New events keep being buffered until the buffer is empty, so order is preserved.
    sendJson(
      socket,
      JSON.stringify({
        type: 'snapshot',
        match: replay.match,
        seq: replay.highestSeq,
      }),
    );

    if (!(await sendReplay(entry, replay.balls))) return;
    while (entry.buffer.length > 0) {
      const buffered = entry.buffer.sort((a, b) => a.seq - b.seq);
      entry.buffer = [];
      if (!(await sendReplay(entry, buffered))) return;
    }

    // Must follow the empty-buffer check with no await in between.
    entry.state = 'live';
  });

  function publishBall(matchId, ball) {
    const set = subscriptions.get(matchId);
    if (!set || set.size === 0) return;

    // Serialize once per ball for all live subscribers.
    const message = JSON.stringify({ type: 'ball', ...ball });
    for (const entry of set) {
      if (entry.closed) continue;
      if (entry.state === 'buffering') {
        entry.buffer.push(ball);
        if (entry.buffer.length > maxBufferedEvents) {
          removeClient(matchId, entry);
          entry.socket.close(1013, 'Too many events while replaying');
        }
      } else if (ball.seq > entry.lastSentSeq) {
        // Too far behind: drop it; the client reconnects with `since` and replays.
        if (entry.socket.bufferedAmount > maxBufferedBytes) {
          removeClient(matchId, entry);
          entry.socket.terminate();
          continue;
        }
        sendJson(entry.socket, message);
        entry.lastSentSeq = ball.seq;
      }
    }
  }

  function clientCount(matchId) {
    return subscriptions.get(matchId)?.size ?? 0;
  }

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      // Also covers CLOSING sockets: a client that stops reading mid-close would otherwise
      // hold its replay until the 30 s close timeout of ws.
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  let closing;
  function close() {
    closing ??= new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const client of wss.clients) {
        client.close(1001, 'Server shutting down');
      }
      // A client that never answers the close handshake must not block shutdown.
      const grace = setTimeout(() => {
        for (const client of wss.clients) client.terminate();
      }, CLOSE_GRACE_MS);
      wss.close(() => {
        clearTimeout(grace);
        resolve();
      });
    });
    return closing;
  }

  return { wss, publishBall, clientCount, close };
}
