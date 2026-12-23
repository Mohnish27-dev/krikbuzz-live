# Day 3 roadmap

Real-time infrastructure, predictions and leaderboard. Targets M3 (20 marks) and M4 (15 marks). Tick an item only when the judge has evidence for it.

## Phase 3.1: WebSocket server

Endpoint: `/ws?matchId=demo&since=42`

- [x] Native WebSocket endpoint
- [x] Match-specific connections
- [x] Connected-client management
- [x] Real-time broadcasting
- [x] Connection cleanup
- [x] Ping-pong heartbeat
- [x] Automatic reconnection
- [x] Exponential backoff
- [x] Slow-client handling
- [x] Duplicate-event prevention

## Phase 3.2: Reliable missed-ball recovery

Reconnect → read last sequence → buffer live deliveries → fetch missed records → replay → flush buffer in order → resume live.

- [x] Store last processed sequence number
- [x] Detect connection loss
- [x] Reconnect using `since`
- [x] Buffer incoming deliveries during replay
- [x] Fetch missed deliveries
- [x] Replay in ascending order
- [x] Remove duplicate events
- [x] Resume live broadcasting
- [x] Recover any sequence gaps

## Phase 3.3: Prediction engine

- [x] Three prediction buckets
- [x] Next-over prediction window
- [x] Server-side locking
- [x] One prediction per fan per over
- [x] Database uniqueness constraint
- [x] Concurrent request protection
- [x] Over completion detection
- [x] Automatic points calculation
- [x] Prevention of double scoring

## Phase 3.4: Live leaderboard

APIs: `POST /api/matches/:id/predictions`, `GET /api/matches/:id/leaderboard`

- [ ] Total points calculation
- [ ] User rankings
- [ ] Tie-handling rules
- [ ] Current-user position
- [ ] Live leaderboard updates
- [ ] Prediction history

## Phase 3.5: Redis integration (groundwork for G1)

- [ ] Redis connection
- [ ] Publisher and subscriber configuration
- [ ] Match-specific channels
- [ ] Cross-instance broadcasting
- [ ] Verify two WebSocket instances if core functionality is stable

## Phase 3.6: Frontend integration

- [ ] Live scoreboard updates
- [ ] Animated score changes
- [ ] Live delivery timeline
- [ ] Connection status
- [ ] Prediction cards
- [ ] Prediction lock status
- [ ] Leaderboard interface

## Testing

- [ ] Connect 50 simultaneous WebSocket clients
- [ ] Check missed deliveries
- [ ] Check duplicate deliveries
- [ ] Check incorrect ordering
- [ ] Measure delivery latency
- [ ] Test simultaneous prediction submissions
- [ ] Test reconnection during live broadcasting
