import { WebSocket, WebSocketServer } from 'ws';

function parseSince(raw) {
  if (raw === null || raw === '') return 0;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function attachWebSocketHub(server, { store, path = '/ws', logger = console }) {
  const wss = new WebSocketServer({ server, path });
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

  wss.on('connection', async (socket, request) => {
    let url;
    try {
      url = new URL(request.url ?? path, 'http://localhost');
    } catch {
      socket.close(1008, 'Invalid WebSocket URL');
      return;
    }

    const matchId = url.searchParams.get('matchId');
    const since = parseSince(url.searchParams.get('since'));
    if (!matchId || since === null) {
      socket.close(1008, 'Required: matchId and non-negative integer since');
      return;
    }

    // 1. Register in buffering mode BEFORE reading committed state from storage.
    const entry = {
      socket,
      state: 'buffering',
      buffer: [],
      lastSentSeq: since,
      closed: false,
    };
    addClient(matchId, entry);

    socket.on('close', () => {
      entry.closed = true;
      entry.buffer = [];
      removeClient(matchId, entry);
    });
    socket.on('error', () => {
      entry.closed = true;
      entry.buffer = [];
      removeClient(matchId, entry);
    });

    // 2. Read committed snapshot H and all rows with since < seq <= H.
    let replay;
    try {
      replay = await store.getSnapshotAndBallsSince(matchId, since);
    } catch (error) {
      logger.error?.(`WebSocket replay failed for "${matchId}":`, error);
      if (!entry.closed) {
        socket.close(1011, 'Replay query failed');
      }
      return;
    }

    if (entry.closed || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!replay) {
      socket.close(1008, `Unknown matchId: ${matchId}`);
      return;
    }

    // 3. Flush snapshot, replay rows, and buffered live events above H
    // in one synchronous turn, deduplicating and switching straight to live.
    sendJson(
      socket,
      JSON.stringify({
        type: 'snapshot',
        match: replay.match,
        seq: replay.highestSeq,
      }),
    );

    for (const ball of replay.balls) {
      if (ball.seq > entry.lastSentSeq) {
        sendJson(socket, JSON.stringify({ type: 'ball', ...ball }));
        entry.lastSentSeq = ball.seq;
      }
    }

    const buffered = entry.buffer.sort((a, b) => a.seq - b.seq);
    entry.buffer = [];
    for (const ball of buffered) {
      if (ball.seq > entry.lastSentSeq) {
        sendJson(socket, JSON.stringify({ type: 'ball', ...ball }));
        entry.lastSentSeq = ball.seq;
      }
    }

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
      } else if (ball.seq > entry.lastSentSeq) {
        sendJson(entry.socket, message);
        entry.lastSentSeq = ball.seq;
      }
    }
  }

  function close() {
    return new Promise((resolve) => {
      for (const client of wss.clients) {
        client.close(1001, 'Server shutting down');
      }
      wss.close(() => resolve());
    });
  }

  return { wss, publishBall, close };
}
